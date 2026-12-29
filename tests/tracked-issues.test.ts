// The daily sweep and the status-change rebuild, for both issue sources.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db, pool } from "../src/db/client.js";
import { apiClients, boards, contents, items, jobs, links, workspaces } from "../src/db/schema.js";
import { generateToken, hashToken, type AuthedClient } from "../src/core/auth.js";
import { getBoard } from "../src/core/boards.js";
import { redactEntity } from "../src/core/corpus.js";
import { createItem } from "../src/core/items.js";
import { parseStatus } from "../src/core/issue-status.js";
import { refreshAllTrackedIssues, startIssueSweep } from "../src/core/issue-sweep.js";
import { attachLinearIssue } from "../src/core/linear-issues.js";
import { attachShortcutStory, refreshShortcutStories } from "../src/core/shortcut-stories.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { buildApp } from "../src/rest/server.js";
import { dead, fakeShortcut, type FakeStory } from "./shortcut-fake.js";

const suffix = randomUUID().slice(0, 8);
const token = generateToken();
let writer: AuthedClient;
let boardId: string;

const firstId = 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
let seq = 0;
const nextStory = (over: Partial<FakeStory> = {}): FakeStory => ({ id: firstId + seq++, name: "S", description: "b", ...over });
const url = (s: FakeStory) => `https://app.shortcut.com/acme/story/${s.id}`;

/** Linear fake answering by identifier; unknown identifiers are a missing issue. */
const fakeLinear = (issues: Record<string, { state: string; description?: string }>): typeof fetch =>
  (async (_url: unknown, init?: RequestInit) => {
    const id = JSON.parse(String(init!.body)).variables.id as string;
    const found = issues[id];
    const issue = found && {
      identifier: id,
      title: "L",
      description: found.description ?? "b",
      updatedAt: "2026-08-10T00:00:00.000Z",
      state: { name: found.state },
      children: { nodes: [] },
    };
    return { ok: true, json: async () => ({ data: { issue: issue ?? null } }) };
  }) as unknown as typeof fetch;

beforeAll(async () => {
  const [w] = await db
    .insert(apiClients)
    .values({ name: `ti-writer-${suffix}`, tokenHash: hashToken(token), scopes: ["read", "write"] })
    .returning();
  writer = { id: w!.id, name: w!.name, scopes: w!.scopes };
  const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.slug, "personal") });
  const [b] = await db
    .insert(boards)
    .values({ workspaceId: ws!.id, name: `ti-${suffix}`, statusSet: [{ key: "todo", label: "Todo" }], laneSet: [] })
    .returning();
  boardId = b!.id;
});

afterAll(async () => {
  await db.execute(sql`DELETE FROM links WHERE created_by_client_id = ${writer.id}::uuid`);
  await db.execute(sql`DELETE FROM jobs WHERE subject_id IN (SELECT id FROM items WHERE board_id = ${boardId}::uuid)`);
  await db.execute(sql`DELETE FROM jobs WHERE subject_id IN (SELECT id FROM contents WHERE created_by_client_id = ${writer.id}::uuid)`);
  await db.execute(sql`DELETE FROM contents WHERE created_by_client_id = ${writer.id}::uuid`);
  await db.execute(sql`DELETE FROM items WHERE board_id = ${boardId}::uuid`);
  await db.execute(sql`DELETE FROM boards WHERE id = ${boardId}::uuid`);
  await db.delete(apiClients).where(eq(apiClients.id, writer.id));
  await pool.end();
});

const rowById = async (id: string) => (await db.query.contents.findFirst({ where: eq(contents.id, id) }))!;
const jobCount = async (kind: string, id: string) =>
  (await db.execute(sql`SELECT 1 FROM jobs WHERE kind=${kind} AND subject_id=${id}::uuid`)).rows.length;
const rebuilds = (ids: string[]) => Promise.all(ids.map((id) => jobCount("item_context", id)));
const clearJobs = async (...ids: string[]) => {
  for (const id of ids) await db.execute(sql`DELETE FROM jobs WHERE subject_id=${id}::uuid`);
};
const sweep = (keys: { linear?: string; shortcut?: string }, fetchImpl: typeof fetch) =>
  refreshAllTrackedIssues(db, { linear: keys.linear ?? null, shortcut: keys.shortcut ?? null }, fetchImpl, 0);

/** `n` items all tracking one story, with a clean job queue. */
async function shared(n: number, over: Partial<FakeStory> = {}) {
  const story = nextStory(over);
  const ids: string[] = [];
  let contentId = "";
  for (let i = 0; i < n; i++) {
    const item = await createItem(db, boardId, { name: `shared-${story.id}-${i}` });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(story) }, "k", fakeShortcut([story]).fetchImpl);
    ids.push(item.id);
    contentId = content.id;
  }
  await clearJobs(...ids, contentId);
  return { story, ids, contentId };
}

/** `db`, with every job insert made inside a transaction passed to `onJob` first. */
const watchingJobs = (onJob: (job: { kind: string; subjectId: string }) => void) =>
  new Proxy(db, {
    get(target, key) {
      if (key !== "transaction") return Reflect.get(target, key);
      return (fn: Parameters<typeof db.transaction>[0]) =>
        target.transaction((tx) => {
          const insert = tx.insert.bind(tx);
          vi.spyOn(tx, "insert").mockImplementation(((table: Parameters<typeof insert>[0]) => {
            if (table !== jobs) return insert(table);
            return {
              values: (job: typeof jobs.$inferInsert) => {
                onJob(job);
                return insert(jobs).values(job);
              },
            };
          }) as never);
          return fn(tx);
        });
    },
  });

describe("parseStatus", () => {
  it("reads the first line, with or without a date", () => {
    expect(parseStatus("Status: In Progress · updated 2026-08-10\nBody.")).toBe("In Progress");
    expect(parseStatus("Status: Done\nBody.")).toBe("Done");
  });

  it("is null for a row never fetched, or without a status line", () => {
    expect(parseStatus(null)).toBeNull();
    expect(parseStatus("Body.\nStatus: Done")).toBeNull();
  });
});

describe("a status change rebuilds the items tracking the issue", () => {
  it("in a compile: every other item, not the one being compiled", async () => {
    const { story, ids, contentId } = await shared(3);
    await refreshShortcutStories(db, ids[0]!, "k", fakeShortcut([{ ...story, state: 3 }]).fetchImpl);
    expect(await rebuilds(ids)).toEqual([0, 1, 1]);
    expect(parseStatus((await rowById(contentId)).body)).toBe("Done");
  });

  it("in the sweep: every item", async () => {
    const { story, ids, contentId } = await shared(2);
    const result = await sweep({ shortcut: "k" }, fakeShortcut([{ ...story, state: 3 }]).fetchImpl);
    expect(result.shortcut).toMatchObject({ refreshed: 1, changed: 1 });
    expect(await rebuilds(ids)).toEqual([1, 1]);
    expect(await jobCount("embed", contentId)).toBe(1);
  });

  it("when another item attaches the already-tracked issue", async () => {
    const { story, ids } = await shared(1);
    const second = await createItem(db, boardId, { name: `second-${story.id}` });
    await attachShortcutStory(db, writer, { itemId: second.id, url: url(story) }, "k", fakeShortcut([{ ...story, state: 3 }]).fetchImpl);
    expect(await rebuilds([ids[0]!, second.id])).toEqual([1, 1]);
  });

  it("for a Linear issue too", async () => {
    const id = `ENG-${firstId}`;
    const issueUrl = `https://linear.app/ti-${suffix}/issue/${id}`;
    const a = await createItem(db, boardId, { name: "li-a" });
    const b = await createItem(db, boardId, { name: "li-b" });
    const before = fakeLinear({ [id]: { state: "Todo" } });
    const { content } = await attachLinearIssue(db, writer, { itemId: a.id, url: issueUrl }, "k", before);
    await attachLinearIssue(db, writer, { itemId: b.id, url: issueUrl }, "k", before);
    await clearJobs(a.id, b.id);

    const result = await sweep({ linear: "k" }, fakeLinear({ [id]: { state: "Done" } }));
    expect(result.linear).toMatchObject({ refreshed: 1, changed: 1 });
    expect(await rebuilds([a.id, b.id])).toEqual([1, 1]);
    expect(parseStatus((await rowById(content.id)).body)).toBe("Done");
  });
});

describe("what does not rebuild", () => {
  it("no change at all", async () => {
    const { story, ids, contentId } = await shared(2);
    const result = await sweep({ shortcut: "k" }, fakeShortcut([story]).fetchImpl);
    expect(result.shortcut).toMatchObject({ refreshed: 1, changed: 0 });
    expect(await rebuilds(ids)).toEqual([0, 0]);
    expect(await jobCount("embed", contentId)).toBe(0);
  });

  it("a body-only change still updates and re-embeds the row", async () => {
    const { story, ids, contentId } = await shared(2);
    await sweep({ shortcut: "k" }, fakeShortcut([{ ...story, description: "New body." }]).fetchImpl);
    expect((await rowById(contentId)).body).toContain("New body.");
    expect(await rebuilds(ids)).toEqual([0, 0]);
    expect(await jobCount("embed", contentId)).toBe(1);
  });
});

describe("the sweep", () => {
  it("keeps the row when the fetch fails, and counts it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ids, contentId } = await shared(1);
    const before = await rowById(contentId);
    const result = await sweep({ shortcut: "k" }, dead);
    expect(result.shortcut!.refreshed).toBe(0);
    expect(result.shortcut!.failed).toBeGreaterThanOrEqual(1);
    expect(await rowById(contentId)).toEqual(before);
    expect(await rebuilds(ids)).toEqual([0]);
  });

  it("skips redacted rows", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { story, contentId } = await shared(1);
    await redactEntity(db, "content", contentId, writer);
    const fake = fakeShortcut([{ ...story, state: 3 }]);
    await sweep({ shortcut: "k" }, fake.fetchImpl);
    expect(fake.calls.map((c) => c.path)).not.toContain(`/stories/${story.id}`);
    expect((await rowById(contentId)).body).toBeNull();
  });

  it("skips a source without a key", async () => {
    const { story, contentId } = await shared(1);
    const fake = fakeShortcut([{ ...story, state: 3 }]);
    const result = await sweep({ linear: "k" }, fake.fetchImpl);
    expect(result.shortcut).toBeUndefined();
    expect(fake.calls.filter((c) => c.path.startsWith("/stories/"))).toEqual([]);
    expect(parseStatus((await rowById(contentId)).body)).toBe("In Progress");
  });

  it("rolls the row back when the rebuild cannot be queued", async () => {
    const { story, ids, contentId } = await shared(2);
    const before = await rowById(contentId);
    const failing = watchingJobs(() => {
      throw new Error("queue down");
    });
    const moved = fakeShortcut([{ ...story, state: 3 }]).fetchImpl;
    await expect(refreshShortcutStories(failing, ids[0]!, "k", moved)).rejects.toThrow("queue down");
    const result = await refreshAllTrackedIssues(failing, { linear: null, shortcut: "k" }, moved, 0);
    expect(result.shortcut!.refreshed).toBe(0);
    expect(await rowById(contentId)).toEqual(before);
    expect(await rebuilds(ids)).toEqual([0, 0]);

    // A body-only change queues just the re-embed, which must hold the row back too.
    const edited = fakeShortcut([{ ...story, description: "New body." }]).fetchImpl;
    await expect(refreshShortcutStories(failing, ids[0]!, "k", edited)).rejects.toThrow("queue down");
    expect(await rowById(contentId)).toEqual(before);
    expect(await jobCount("embed", contentId)).toBe(0);
  });

  it("logs a failed row by id and error code, never the message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { story, contentId } = await shared(1);
    const failing = watchingJobs((job) => {
      if (job.subjectId !== contentId) return;
      throw Object.assign(new Error("secret title and body"), { name: "QueueError", code: "X1" });
    });
    warn.mockClear();
    await refreshAllTrackedIssues(failing, { linear: null, shortcut: "k" }, fakeShortcut([{ ...story, state: 3 }]).fetchImpl, 0);
    const lines = warn.mock.calls.map((c) => c.join(" "));
    expect(lines.find((l) => l.includes(contentId))).toMatch(/QueueError.*X1/);
    expect(lines.join("\n")).not.toContain("secret");
    warn.mockRestore();
  });

  it("logs a row whose fetch gives no snapshot by its id alone", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const item = await createItem(db, boardId, { name: `gone-${suffix}` });
    const identifier = `GONE-${firstId}`;
    const { content } = await attachLinearIssue(
      db,
      writer,
      { itemId: item.id, url: `https://linear.app/acme/issue/${identifier}/secret-slug` },
      "k",
      fakeLinear({ [identifier]: { state: "Todo", description: "secret body" } }),
    );
    warn.mockClear();
    await sweep({ linear: "k" }, fakeLinear({}));
    const lines = warn.mock.calls.map((c) => c.join(" "));
    expect(lines.filter((l) => l.includes(content.id))).toEqual([`tracked issue sweep: content ${content.id} failed (no snapshot)`]);
    expect(lines.join("\n")).not.toContain("secret");
    warn.mockRestore();
  });

  it("does not fetch an issue nothing tracks any more", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { story, contentId } = await shared(1);
    await db.delete(links).where(and(eq(links.toId, contentId), eq(links.linkType, "tracks")));
    const fake = fakeShortcut([story]);
    await sweep({ shortcut: "k" }, fake.fetchImpl);
    expect(fake.calls.map((c) => c.path)).not.toContain(`/stories/${story.id}`);
  });

  it("pauses between rows", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await shared(1);
    const b = await shared(1);
    const fake = fakeShortcut([a.story, b.story]);
    const at: number[] = [];
    const timed = ((url: unknown, init?: RequestInit) => {
      if (/\/stories\/\d+$/.test(String(url))) at.push(Date.now());
      return fake.fetchImpl(url as string, init);
    }) as typeof fetch;
    // Sweep only these two rows: the time taken must not grow with what the database already holds.
    const ours = new Proxy(db, {
      get(target, key) {
        if (key !== "execute") return Reflect.get(target, key);
        return async (query: Parameters<typeof db.execute>[0]) => {
          const { rows } = await target.execute(query);
          return { rows: rows.filter((r) => r.id === a.contentId || r.id === b.contentId) };
        };
      },
    });
    await refreshAllTrackedIssues(ours, { linear: null, shortcut: "k" }, timed, 60);
    expect(at.length).toBe(2);
    // A few ms of slack: timers and Date.now() do not share a clock.
    expect(Math.min(...at.slice(1).map((t, i) => t - at[i]!))).toBeGreaterThanOrEqual(55);
  });
});

describe("concurrent writers", () => {
  it("queues rebuilds in item id order, so two refreshes sharing items cannot deadlock", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const story = nextStory();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await createItem(db, boardId, { name: `order-${story.id}-${i}` })).id);
    ids.sort();
    for (const itemId of [...ids].reverse()) {
      await attachShortcutStory(db, writer, { itemId, url: url(story) }, "k", fakeShortcut([story]).fetchImpl);
    }
    await clearJobs(...ids);

    const queued: string[] = [];
    const watched = watchingJobs((job) => {
      if (ids.includes(job.subjectId)) queued.push(job.subjectId);
    });
    await refreshAllTrackedIssues(watched, { linear: null, shortcut: "k" }, fakeShortcut([{ ...story, state: 3 }]).fetchImpl, 0);
    expect(queued).toEqual(ids);
  });

  it("does not restore the text of a row redacted while the refresh waits for it", async () => {
    const { story, ids, contentId } = await shared(2);
    const redactor = await pool.connect();
    try {
      await redactor.query("BEGIN");
      await redactor.query("UPDATE contents SET body=NULL, redacted_at=now() WHERE id=$1", [contentId]);
      const refresh = refreshShortcutStories(db, ids[0]!, "k", fakeShortcut([{ ...story, state: 3 }]).fetchImpl);
      await vi.waitFor(async () => {
        const waiting = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
        );
        expect(waiting.rows.length).toBeGreaterThan(0);
      });
      await redactor.query("COMMIT");
      await refresh;
    } finally {
      // Destroyed, not pooled: a failure above leaves the transaction open.
      redactor.release(true);
    }
    expect((await rowById(contentId)).body).toBeNull();
    expect(await rebuilds(ids)).toEqual([0, 0]);
  });
});

describe("startIssueSweep", () => {
  const counts = { refreshed: 1, failed: 0, changed: 0 };
  const fakeLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

  it("runs at start and again after 24 hours, warning when a row failed", async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn(async () => ({ shortcut: counts }));
      const log = fakeLog();
      startIssueSweep(db, { linear: null, shortcut: "k" }, log, run);
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect(log.info).toHaveBeenCalledTimes(1);
      expect(log.warn).not.toHaveBeenCalled();

      run.mockResolvedValue({ shortcut: { ...counts, failed: 1 } });
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 - 1);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a run that rejects and keeps the process alive, at start and daily", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    // setImmediate stays real, so a rejection nobody caught gets reported before the asserts.
    vi.useFakeTimers({ toFake: ["setInterval"] });
    try {
      const boom = new Error("db down");
      const run = vi.fn(async () => Promise.reject(boom));
      const log = fakeLog();
      startIssueSweep(db, { linear: null, shortcut: "k" }, log, run);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      await new Promise((resolve) => setImmediate(resolve));
      expect(run).toHaveBeenCalledTimes(2);
      expect(unhandled).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledTimes(2);
      expect(log.error).toHaveBeenLastCalledWith(boom, "tracked issue sweep failed");
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("does nothing without a key", async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn(async () => ({}));
      startIssueSweep(db, { linear: null, shortcut: null }, fakeLog(), run);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(run).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("get_board", () => {
  it("is compact over MCP, with the status on each issue; full over REST", async () => {
    const { ids } = await shared(1);
    await db
      .update(items)
      .set({ description: "Long framing.", context: "Long synthesis.", link: "https://example.com/spec" })
      .where(eq(items.id, ids[0]!));

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([buildMcpServer(db, writer).connect(a), client.connect(b)]);
    const res = await client.callTool({ name: "get_board", arguments: { board_id: boardId } });
    await client.close();
    const compact = JSON.parse((res.content as { text: string }[])[0]!.text);
    const full = await getBoard(db, boardId);

    expect(compact.board).toEqual(JSON.parse(JSON.stringify(full.board)));
    const row = compact.items_by_status.todo.find((i: { id: string }) => i.id === ids[0]);
    const source = full.items_by_status.todo!.find((i) => i.id === ids[0])!;
    expect(row).toEqual({
      id: source.id,
      name: source.name,
      lane: null,
      priority: null,
      progress: 0,
      dueDate: null,
      link: "https://example.com/spec",
      version: source.version,
      updatedAt: source.updatedAt.toISOString(),
      trackedIssues: [{ identifier: source.trackedIssues[0]!.identifier, status: "In Progress" }],
    });

    const app = await buildApp(db);
    const rest = await app.inject({ method: "GET", url: `/api/v1/board/${boardId}`, headers: { authorization: `Bearer ${token}` } });
    await app.close();
    const restRow = rest.json().items_by_status.todo.find((i: { id: string }) => i.id === ids[0]);
    expect(restRow).toMatchObject({ description: "Long framing.", context: "Long synthesis." });
    expect(restRow.trackedIssues[0]).toMatchObject({ status: "In Progress", title: expect.any(String), url: expect.any(String) });
  });
});
