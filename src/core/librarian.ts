import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { enqueueJob } from "./jobs.js";

const L = config.capture.librarian;

/** Deterministic uuid for a candidate pair → jobs_pending_uq dedupes per pair. */
function pairKey(aId: string, bId: string): string {
  const h = createHash("md5").update([aId, bId].sort().join(":")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export type LibrarianPair = {
  a_type: string;
  a_id: string;
  b_type: string;
  b_id: string;
  sim: number;
};

/**
 * Nightly resonance sweep: picks the pairs the model will judge. Candidates are each
 * entry's few nearest others (so a cluster of near-identical entries can't use up the
 * night), newest entries first. Skipped: pairs already linked, already decided, or
 * already judged unrelated — unless either side was re-embedded since that verdict.
 * Enqueues one `librarian` job per pair (bounded per run). Deterministic — same pair,
 * same job key. The pairwise scan is O(n²); fine at this corpus scale (add ANN
 * pre-filtering if it grows).
 */
export async function librarianSweep(db: Db, limit: number = L.maxCandidatesPerRun): Promise<number> {
  const rows = (
    await db.execute(sql`
      WITH pairs AS MATERIALIZED (
        SELECT a.entity_type AS a_type, a.entity_id AS a_id, b.entity_type AS b_type, b.entity_id AS b_id,
               (1 - (a.embedding <=> b.embedding))::float4 AS sim,
               greatest(a.created_at, b.created_at) AS newest,
               greatest(a.updated_at, b.updated_at) AS changed
        FROM embeddings a
        JOIN embeddings b ON row(a.entity_type, a.entity_id) < row(b.entity_type, b.entity_id)
        WHERE (1 - (a.embedding <=> b.embedding)) >= ${L.minSimilarity}
      ), ranked AS (
        SELECT a_id, b_id, row_number() OVER (PARTITION BY entry ORDER BY sim DESC, a_id, b_id) AS nearness
        FROM (SELECT a_id AS entry, a_id, b_id, sim FROM pairs
              UNION ALL SELECT b_id, a_id, b_id, sim FROM pairs) sides
      )
      SELECT p.a_type, p.a_id, p.b_type, p.b_id, p.sim
      FROM pairs p
      WHERE (p.a_id, p.b_id) IN (SELECT a_id, b_id FROM ranked WHERE nearness <= ${L.neighborsPerEntry})
        AND NOT EXISTS (
          SELECT 1 FROM links l WHERE
            (l.from_type=p.a_type AND l.from_id=p.a_id AND l.to_type=p.b_type AND l.to_id=p.b_id)
            OR (l.from_type=p.b_type AND l.from_id=p.b_id AND l.to_type=p.a_type AND l.to_id=p.a_id)
        )
        AND NOT EXISTS (
          SELECT 1 FROM proposals d WHERE d.status <> 'rejected' AND (
            (d.from_type=p.a_type AND d.from_id=p.a_id AND d.to_type=p.b_type AND d.to_id=p.b_id)
            OR (d.from_type=p.b_type AND d.from_id=p.b_id AND d.to_type=p.a_type AND d.to_id=p.a_id))
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs j WHERE j.kind='librarian' AND j.status='done'
            AND j.payload->>'a_id' = p.a_id::text AND j.payload->>'b_id' = p.b_id::text
            AND j.created_at >= p.changed
        )
      ORDER BY p.newest DESC, p.sim DESC
      LIMIT ${limit}`)
  ).rows as unknown as LibrarianPair[];

  for (const p of rows) {
    await enqueueJob(db, "librarian", pairKey(p.a_id, p.b_id), {
      a_type: p.a_type,
      a_id: p.a_id,
      b_type: p.b_type,
      b_id: p.b_id,
      sim: p.sim,
    });
  }
  return rows.length;
}
