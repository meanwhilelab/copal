import { sql } from "drizzle-orm";
import { config } from "../config.js";
import { judgePair, todaysCostMicros } from "../core/housekeeper.js";
import { enqueueItemContext } from "../core/jobs.js";
import { AUTO_LINK_TYPE } from "../core/links.js";
import { providerFromEnv } from "../core/llm.js";
import { db, pool } from "../db/client.js";

// Have the model decide every automatic link that has no reason yet, and every link
// proposal still waiting. Safe to stop and re-run: decided pairs drop out of the list.
// Stops at the daily spend cap. Run: node dist/cli/rejudge-links.js
const provider = providerFromEnv();
if (!provider) throw new Error("no LLM provider configured");
const pairs = (
  await db.execute(sql`
    SELECT p.from_type, p.from_id, p.to_type, p.to_id, p.score FROM proposals p
    WHERE p.kind='link' AND p.to_id IS NOT NULL AND (p.status='pending' OR EXISTS (
      SELECT 1 FROM links l WHERE l.link_type=${AUTO_LINK_TYPE} AND l.note IS NULL
        AND l.from_type=p.from_type AND l.from_id=p.from_id AND l.to_type=p.to_type AND l.to_id=p.to_id))
    ORDER BY p.score DESC`)
).rows as { from_type: string; from_id: string; to_type: string; to_id: string; score: number }[];
console.log(`rejudge-links: ${pairs.length} pair(s)`);

const tally: Record<string, number> = {};
const stale = new Set<string>(); // items to recompile once, at the end
let next = 0;
let capped = false;
const worker = async () => {
  while (!capped && next < pairs.length) {
    const p = pairs[next++]!;
    if ((await todaysCostMicros(db)) >= config.capture.housekeeper.dailyCapEur * 1_000_000) {
      capped = true;
      break;
    }
    let outcome: string;
    try {
      const r = await judgePair(db, provider, {
        aType: p.from_type, aId: p.from_id, bType: p.to_type, bId: p.to_id, score: p.score,
      });
      outcome = r.verdict;
      for (const id of r.itemIds) stale.add(id);
    } catch (err) {
      outcome = "failed";
      console.warn(`${p.from_id} / ${p.to_id}:`, err instanceof Error ? err.message : err);
    }
    tally[outcome] = (tally[outcome] ?? 0) + 1;
    const done = Object.values(tally).reduce((a, b) => a + b, 0);
    if (done % 100 === 0) console.log(done, JSON.stringify(tally));
  }
};
try {
  await Promise.all(Array.from({ length: 5 }, worker));
} finally {
  for (const id of stale) await enqueueItemContext(db, id);
  console.log(`done${capped ? " (stopped at the daily cap)" : ""}:`, JSON.stringify(tally), `items to recompile: ${stale.size}`);
  await pool.end();
}
