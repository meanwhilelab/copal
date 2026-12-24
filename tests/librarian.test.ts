import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { apiClients, embeddings, ideas, items, jobs, links, proposals, sessions, workspaces } from "../src/db/schema.js";
import type { AuthedClient } from "../src/core/auth.js";
import { generateToken, hashToken } from "../src/core/auth.js";
import type { LlmProvider } from "../src/core/llm.js";
import { housekeeperTick } from "../src/core/housekeeper.js";
import { librarianSweep } from "../src/core/librarian.js";
import { acceptProposal, createProposal, dismissProposal, listProposals } from "../src/core/proposals.js";

const suffix = randomUUID().slice(0, 8);
const token = generateToken();
let writer: AuthedClient;
let wsId: string;

const unit = (slot: number, eps = 0) => {
  const v = new Array(1536).fill(0);
  v[slot] = 1 - eps;
  if (eps) v[(slot + 1) % 1536] = eps;
  return v;
};

const mkIdea = async (title: string, vector: number[]) => {
  const [i] = await db
    .insert(ideas)
    .values({ workspaceId: wsId, title, description: title, createdByClientId: writer.id })
    .returning();
  await db.insert(embeddings).values({
    entityType: "idea", entityId: i!.id, model: "fake", dim: 1536, sourceHash: randomUUID(), embedding: vector,
  });
  return i!.id;
};

const verdictProvider = (v: object): LlmProvider => ({
  model: "gemini-3.1-flash-lite",
  complete: async () => ({ text: JSON.stringify(v), inputTokens: 50, outputTokens: 20 }),
});
const linkVerdict = verdictProvider({ kind: "link", link_type: "relates_to", rationale: "both concern the same theme" });
const mergeVerdict = verdictProvider({ kind: "merge", rationale: "near-duplicate" });

beforeAll(async () => {
  const [w] = await db
    .insert(apiClients)
    .values({ name: `lib-${suffix}`, tokenHash: hashToken(token), scopes: ["read", "write"] })
    .returning();
  writer = { id: w!.id, name: w!.name, scopes: w!.scopes };
  const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.slug, "personal") });
  wsId = ws!.id;
  await db.execute(sql`DELETE FROM llm_usage`);
  await db.execute(sql`DELETE FROM jobs`);
  // Clean slate so the pairwise sweep only sees this test's vectors (a prior
  // crashed run could otherwise leave embeddings that crowd the candidate limit).
  await db.execute(sql`DELETE FROM proposals`);
  await db.execute(sql`DELETE FROM embeddings`);
});

afterAll(async () => {
  await db.execute(sql`DELETE FROM proposals`);
  await db.execute(sql`DELETE FROM embeddings WHERE entity_id IN (SELECT id FROM ideas WHERE created_by_client_id=${writer.id}::uuid)`);
  await db.execute(sql`DELETE FROM jobs`);
  await db.execute(sql`DELETE FROM links WHERE created_by_client_id=${writer.id}::uuid OR link_type='auto_related'`);
  await db.execute(sql`DELETE FROM ideas WHERE created_by_client_id=${writer.id}::uuid`);
  await db.execute(sql`DELETE FROM sessions WHERE client_id=${writer.id}::uuid`);
  await db.execute(sql`DELETE FROM llm_usage`);
  await db.delete(apiClients).where(eq(apiClients.id, writer.id));
  await pool.end();
});

describe("Librarian sweep + proposals", () => {
  const linksBetween = async (a: string, b: string) =>
    (
      await db.execute(sql`SELECT link_type FROM links
        WHERE from_id IN (${a}::uuid, ${b}::uuid) AND to_id IN (${a}::uuid, ${b}::uuid)`)
    ).rows.map((r) => r.link_type);
  const statusOf = async (a: string) =>
    (await db.execute(sql`SELECT status FROM proposals WHERE from_id=${a}::uuid OR to_id=${a}::uuid`)).rows[0]?.status;

  it("sweep enqueues a job; the worker connects the pair; dedupes on re-sweep", async () => {
    const a = await mkIdea(`lib a ${suffix}`, unit(30));
    const b = await mkIdea(`lib b ${suffix}`, unit(30, 0.5)); // cosine ≈ 0.71: worth asking about

    const enq = await librarianSweep(db);
    expect(enq).toBeGreaterThanOrEqual(1);

    // worker processes the librarian job with the fake link verdict
    await housekeeperTick(db, linkVerdict, null);
    const pending = await listProposals(db);
    expect(pending.some((p) => [p.from_id, p.to_id].includes(a))).toBe(false); // decided, not queued
    expect(await linksBetween(a, b)).toEqual(["auto_related"]);

    // re-sweep must not re-enqueue (already proposed)
    await db.execute(sql`DELETE FROM jobs`);
    const enq2 = await librarianSweep(db);
    const pairStillOpen = enq2; // should be 0 for this pair (a proposal exists)
    expect(pairStillOpen).toBe(0);
  });

  it("accept(link) creates exactly one declared link; dismiss hides a proposal", async () => {
    const a = await mkIdea(`acc a ${suffix}`, unit(40));
    const b = await mkIdea(`acc b ${suffix}`, unit(41));
    await createProposal(db, {
      kind: "link", fromType: "idea", fromId: a, toType: "idea", toId: b,
      score: 0.9, rationale: "r", suggestedLinkType: "relates_to",
    });
    const before = await listProposals(db);
    const prop = before.find((p) => p.from_id === a && p.to_id === b)!;

    await acceptProposal(db, String(prop.id), writer);
    const declared = (await db.execute(
      sql`SELECT count(*)::int AS n FROM links WHERE from_id=${a}::uuid AND to_id=${b}::uuid AND link_type='relates_to'`,
    )).rows[0] as { n: number };
    expect(declared.n).toBe(1);
    const after = await listProposals(db);
    expect(after.find((p) => p.id === prop.id)).toBeFalsy(); // no longer pending
  });

  it("accept(merge) sinks the duplicate entity", async () => {
    const keep = await mkIdea(`merge keep ${suffix}`, unit(50));
    const dup = await mkIdea(`merge dup ${suffix}`, unit(51));
    await createProposal(db, { kind: "merge", fromType: "idea", fromId: keep, toType: "idea", toId: dup, score: 0.95 });
    const list = await listProposals(db);
    const prop = list.find((p) => p.kind === "merge" && p.from_id === keep)!;

    await acceptProposal(db, String(prop.id), writer);
    const dupRow = await db.query.ideas.findFirst({ where: eq(ideas.id, dup) });
    expect(dupRow!.sunkAt).not.toBeNull(); // duplicate sunk
    const keepRow = await db.query.ideas.findFirst({ where: eq(ideas.id, keep) });
    expect(keepRow!.sunkAt).toBeNull(); // survivor stays
  });

  it("a 'merge' verdict on sessions neither merges nor links them (history is never deduped)", async () => {
    const [a] = await db
      .insert(sessions)
      .values({ clientId: writer.id, clientSessionId: `lib-s1-${suffix}`, type: "chat", summary: "wine logistics recap" })
      .returning();
    const [b] = await db
      .insert(sessions)
      .values({ clientId: writer.id, clientSessionId: `lib-s2-${suffix}`, type: "chat", summary: "logistics for wine, again" })
      .returning();
    for (const s of [a!, b!])
      await db.insert(embeddings).values({
        entityType: "session", entityId: s.id, model: "fake", dim: 1536, sourceHash: randomUUID(), embedding: unit(70),
      });
    await db.insert(jobs).values({
      kind: "librarian",
      subjectId: randomUUID(),
      payload: { a_type: "session", a_id: a!.id, b_type: "session", b_id: b!.id, sim: 0.7 },
    });

    await housekeeperTick(db, mergeVerdict, null); // LLM says "merge"
    const prop = (await listProposals(db)).find(
      (p) => [p.from_id, p.to_id].includes(a!.id) && [p.from_id, p.to_id].includes(b!.id),
    );
    expect(prop).toBeFalsy();
    expect(await linksBetween(a!.id, b!.id)).toEqual([]);
  });

  it("dismiss removes a proposal from the pending list", async () => {
    const a = await mkIdea(`dis a ${suffix}`, unit(60));
    const b = await mkIdea(`dis b ${suffix}`, unit(61));
    await createProposal(db, { kind: "link", fromType: "idea", fromId: a, toType: "idea", toId: b, score: 0.8 });
    const prop = (await listProposals(db)).find((p) => p.from_id === a)!;
    await dismissProposal(db, String(prop.id));
    expect((await listProposals(db)).find((p) => p.id === prop.id)).toBeFalsy();
  });

  // Two near-identical ideas the judge has already turned down.
  const rejectedPair = async (slot: number) => {
    await db.execute(sql`DELETE FROM jobs`);
    await db.execute(sql`DELETE FROM proposals`);
    const a = await mkIdea(`rej a ${slot} ${suffix}`, unit(slot));
    const b = await mkIdea(`rej b ${slot} ${suffix}`, unit(slot, 0.02));
    await librarianSweep(db);
    while ((await housekeeperTick(db, verdictProvider({ kind: "none" }), null)) > 0);
    return { a, b };
  };
  const pendingJobsFor = async (a: string, b: string) =>
    (
      await db.execute(sql`SELECT 1 FROM jobs WHERE kind='librarian' AND status='pending'
        AND payload->>'a_id' IN (${a}, ${b}) AND payload->>'b_id' IN (${a}, ${b})`)
    ).rows.length;

  it("a pair judged unrelated is not judged again", async () => {
    const { a, b } = await rejectedPair(200);
    await librarianSweep(db);
    expect(await pendingJobsFor(a, b)).toBe(0);
  });

  it("a rejected pair is judged again once one side's text is re-embedded", async () => {
    const { a, b } = await rejectedPair(210);
    await db.execute(sql`UPDATE embeddings SET updated_at = now() + interval '1 second' WHERE entity_id=${a}::uuid`);
    await librarianSweep(db);
    expect(await pendingJobsFor(a, b)).toBe(1);
  });

  const judge = async (a: string, b: string, verdict: object, sim = 0.6) => {
    await db.execute(sql`DELETE FROM jobs`);
    await db.insert(jobs).values({
      kind: "librarian", subjectId: randomUUID(),
      payload: { a_type: "idea", a_id: a, b_type: "idea", b_id: b, sim },
    });
    await housekeeperTick(db, verdictProvider(verdict), null);
  };
  const yes = { kind: "link", rationale: "same bug" };

  it("the model's yes connects the pair, whatever the similarity, and keeps its reason", async () => {
    const a = await mkIdea(`yes a ${suffix}`, unit(300));
    const b = await mkIdea(`yes b ${suffix}`, unit(305));
    await judge(a, b, yes, 0.51);
    expect(await linksBetween(a, b)).toEqual(["auto_related"]);
    const note = (await db.execute(sql`SELECT note FROM links WHERE from_id=${a}::uuid AND to_id=${b}::uuid`)).rows[0]!.note;
    expect(note).toBe("same bug");
    expect((await listProposals(db)).some((p) => p.from_id === a)).toBe(false); // nothing to review
  });

  it("the model's no removes an earlier automatic link but never a declared one", async () => {
    const a = await mkIdea(`no a ${suffix}`, unit(310));
    const b = await mkIdea(`no b ${suffix}`, unit(315));
    await judge(a, b, yes);
    await judge(a, b, { kind: "none" });
    expect(await linksBetween(a, b)).toEqual([]);
    expect(await statusOf(a)).toBe("rejected");

    const c = await mkIdea(`decl a ${suffix}`, unit(320));
    const d = await mkIdea(`decl b ${suffix}`, unit(325));
    await db.insert(links).values({ fromType: "idea", fromId: c, toType: "idea", toId: d, linkType: "builds_on", createdByClientId: writer.id });
    await judge(c, d, { kind: "none" });
    expect(await linksBetween(c, d)).toEqual(["builds_on"]);
  });

  it("a yes never doubles a declared link, and never overrides a dismissal", async () => {
    const a = await mkIdea(`dbl a ${suffix}`, unit(370));
    const b = await mkIdea(`dbl b ${suffix}`, unit(375));
    await db.insert(links).values({ fromType: "idea", fromId: b, toType: "idea", toId: a, linkType: "builds_on", createdByClientId: writer.id });
    await judge(a, b, yes);
    expect(await linksBetween(a, b)).toEqual(["builds_on"]);

    const c = await mkIdea(`dis2 a ${suffix}`, unit(390));
    const d = await mkIdea(`dis2 b ${suffix}`, unit(395));
    await createProposal(db, { kind: "link", fromType: "idea", fromId: c, toType: "idea", toId: d, score: 0.9 });
    await dismissProposal(db, String((await listProposals(db)).find((p) => p.from_id === c)!.id));
    await judge(c, d, yes);
    expect(await linksBetween(c, d)).toEqual([]);
  });

  it("the model sees each entry's title and date, which a tracked issue's body lacks", async () => {
    const issue = async (n: number) =>
      (
        await db.execute(sql`INSERT INTO contents (workspace_id, title, source_type, source_url, body, created_by_client_id, created_at)
          VALUES (${wsId}::uuid, ${`ENG-${n} — Export job ${suffix}`}, 'linear', ${`https://linear.app/t/issue/${suffix}-${n}`}, 'body only', ${writer.id}::uuid, '2026-08-21')
          RETURNING id`)
      ).rows[0]!.id as string;
    const [a, b] = [await issue(1), await issue(2)];
    await db.execute(sql`DELETE FROM jobs`);
    await db.insert(jobs).values({
      kind: "librarian", subjectId: randomUUID(), payload: { a_type: "content", a_id: a, b_type: "content", b_id: b, sim: 0.7 },
    });
    let prompt = "";
    const spy: LlmProvider = {
      model: "gemini-3.1-flash-lite",
      complete: async (i) => ((prompt = i.user), { text: '{"kind":"none"}', inputTokens: 1, outputTokens: 1, model: "gemini-3.1-flash-lite" }),
    };
    await housekeeperTick(db, spy, null);
    await db.execute(sql`DELETE FROM contents WHERE created_by_client_id=${writer.id}::uuid`);
    expect(prompt).toContain(`ENG-1 — Export job ${suffix}`);
    expect(prompt).toContain("2026-08-21");
  });

  it("a merge verdict still waits for a person", async () => {
    const a = await mkIdea(`mrg a ${suffix}`, unit(350));
    const b = await mkIdea(`mrg b ${suffix}`, unit(355));
    await judge(a, b, { kind: "merge", rationale: "same note twice" }, 0.99);
    expect(await linksBetween(a, b)).toEqual([]);
    expect(await statusOf(a)).toBe("pending");
  });

  it("the sweep takes each entry's five nearest, so a cluster can't use up the night", async () => {
    await db.execute(sql`DELETE FROM jobs`);
    await db.execute(sql`DELETE FROM embeddings`);
    const hub = await mkIdea(`hub ${suffix}`, unit(400));
    const spread = (k: number) => {
      const v = unit(400).map((x) => x * 0.8);
      v[401 + k] = 0.6; // 0.8 to the hub, 0.64 to each other
      return v;
    };
    // Each spoke also has five closer neighbours of its own, so only the hub's own top five count.
    for (let k = 0; k < 7; k++) {
      await mkIdea(`spoke ${k} ${suffix}`, spread(k));
      for (let j = 0; j < 5; j++) await mkIdea(`twin ${k}.${j} ${suffix}`, spread(k).map((x, i) => (i === 420 + k * 5 + j ? 0.05 : x)));
    }
    await librarianSweep(db, 10_000);
    const hubPairs = (await db.execute(sql`SELECT 1 FROM jobs WHERE kind='librarian' AND (payload->>'a_id'=${hub} OR payload->>'b_id'=${hub})`)).rows;
    expect(hubPairs.length).toBe(5);
  });

  it("the sweep judges the newest entries first", async () => {
    await db.execute(sql`DELETE FROM jobs`);
    await db.execute(sql`DELETE FROM embeddings`);
    const oldA = await mkIdea(`old a ${suffix}`, unit(500));
    const oldB = await mkIdea(`old b ${suffix}`, unit(500));
    await db.execute(sql`UPDATE embeddings SET created_at = now() - interval '30 days'`);
    const newA = await mkIdea(`new a ${suffix}`, unit(510));
    const newB = await mkIdea(`new b ${suffix}`, unit(510, 0.4)); // less alike than the old pair
    await librarianSweep(db, 1);
    expect(await pendingJobsFor(newA, newB)).toBe(1);
    expect(await pendingJobsFor(oldA, oldB)).toBe(0);
  });

  it("an item's context reads only its five strongest automatic links, and recompiles when they change", async () => {
    await db.execute(sql`DELETE FROM jobs`);
    const board = (await db.query.boards.findFirst())!;
    const [item] = await db
      .insert(items)
      .values({ boardId: board.id, name: `ctx item ${suffix}`, status: "todo", createdByClientId: writer.id })
      .returning();
    for (let k = 0; k < 7; k++) {
      const idea = await mkIdea(`neighbour-${k}-${suffix}`, unit(520 + k * 3));
      await db.insert(jobs).values({
        kind: "librarian", subjectId: randomUUID(),
        payload: { a_type: "idea", a_id: idea, b_type: "item", b_id: item!.id, sim: 0.6 + k / 100 },
      });
    }
    let prompt = "";
    const spy: LlmProvider = {
      model: "gemini-3.1-flash-lite",
      complete: async (input) => {
        if (input.user.startsWith("ITEM:")) prompt = input.user;
        return { text: input.user.startsWith("ITEM:") ? "a synthesis" : JSON.stringify(yes), inputTokens: 1, outputTokens: 1, model: "gemini-3.1-flash-lite" };
      },
    };
    while ((await housekeeperTick(db, spy, null)) > 0);
    const seen = [0, 1, 2, 3, 4, 5, 6].filter((k) => prompt.includes(`neighbour-${k}-${suffix}`));
    expect(seen).toEqual([2, 3, 4, 5, 6]);
    await db.execute(sql`DELETE FROM links WHERE from_id=${item!.id}::uuid OR to_id=${item!.id}::uuid`);
    await db.delete(items).where(eq(items.id, item!.id));
  });
});
