import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "../src/db/client.js";
import { apiClients, boards, contents, workspaces } from "../src/db/schema.js";
import { generateToken, hashToken, type AuthedClient } from "../src/core/auth.js";
import { redactEntity } from "../src/core/corpus.js";
import { createItem } from "../src/core/items.js";
import { removeLink } from "../src/core/links.js";
import {
  attachShortcutStory,
  refreshShortcutStories,
  NotAShortcutUrlError,
  SHORTCUT_LINK_TYPE,
} from "../src/core/shortcut-stories.js";
import { dead, fakeShortcut, type FakeStory } from "./shortcut-fake.js";

const suffix = randomUUID().slice(0, 8);
const boardName = `sc-board-${suffix}`;
let writer: AuthedClient;
let boardId: string;

// Story id is the row's identity per workspace, so ids are random per run.
const firstId = 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
const sid = (n: number) => firstId + n;
const url = (n: number, slug = "acme") => `https://app.shortcut.com/${slug}/story/${sid(n)}`;
const one = (n: number, name: string, description = "b", over: Partial<FakeStory> = {}) =>
  fakeShortcut([{ id: sid(n), name, description, ...over }]).fetchImpl;
const rowById = (id: string) => db.query.contents.findFirst({ where: eq(contents.id, id) });
const status = "Status: In Progress · updated 2026-08-10";

beforeAll(async () => {
  const [w] = await db
    .insert(apiClients)
    .values({ name: `sc-writer-${suffix}`, tokenHash: hashToken(generateToken()), scopes: ["read", "write"] })
    .returning();
  writer = { id: w!.id, name: w!.name, scopes: w!.scopes };
  const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.slug, "personal") });
  const [b] = await db
    .insert(boards)
    .values({
      workspaceId: ws!.id,
      name: boardName,
      statusSet: [{ key: "todo", label: "Todo" }],
      laneSet: [],
    })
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

describe("attachShortcutStory", () => {
  it("creates the content row and the tracks edge", async () => {
    const item = await createItem(db, boardId, { name: "attach-basic" });
    const { content, link } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(1) }, "k", one(1, "Rework retries", "Parent."));

    expect(content.sourceType).toBe("shortcut");
    expect(content.title).toBe(`sc-${sid(1)} — Rework retries`);
    expect(content.sourceUrl).toBe(url(1));
    expect(content.body).toBe(`${status}\nParent.`);
    expect(content.catalogue).toBeNull();
    expect(link.linkType).toBe(SHORTCUT_LINK_TYPE);
    expect(link.fromId).toBe(item.id);
    expect(link.toId).toBe(content.id);
  });

  it("stores the sub-tasks in the body", async () => {
    const item = await createItem(db, boardId, { name: "attach-tree" });
    const fetchImpl = one(2, "Epic", "Parent.", { subTasks: [{ id: sid(3), name: "Slice" }] });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(2) }, "k", fetchImpl);
    expect(content.body).toContain(`└─ sc-${sid(3)} — Slice [In Progress]`);
  });

  it("canonicalises the URL, so the slugged and bare forms are one row", async () => {
    const item = await createItem(db, boardId, { name: "attach-canon" });
    const a = await attachShortcutStory(db, writer, { itemId: item.id, url: `${url(4)}/ship-it?x=1` }, "k", one(4, "Canon"));
    const b = await attachShortcutStory(db, writer, { itemId: item.id, url: url(4) }, "k", one(4, "Canon"));
    expect(a.content.id).toBe(b.content.id);
    expect(a.link.id).toBe(b.link.id);
  });

  it("keeps one row and takes the new URL when the workspace slug is renamed", async () => {
    const item = await createItem(db, boardId, { name: "attach-rename" });
    const a = await attachShortcutStory(db, writer, { itemId: item.id, url: url(14) }, "k", one(14, "Renamed"));
    const b = await attachShortcutStory(
      db,
      writer,
      { itemId: item.id, url: url(14, "acme-new") },
      "k",
      one(14, "Renamed", "b", { slug: "acme-new" }),
    );
    expect(b.content.id).toBe(a.content.id);
    expect(b.content.sourceUrl).toBe(url(14, "acme-new"));
  });

  it("stores the URL Shortcut reports, not a stale pasted slug", async () => {
    const item = await createItem(db, boardId, { name: "attach-stale" });
    const fetchImpl = one(15, "Stale", "b", { slug: "acme-new" });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(15) }, "k", fetchImpl);
    expect(content.sourceUrl).toBe(url(15, "acme-new"));
  });

  it("shares one content row between two items tracking the same story", async () => {
    const a1 = await createItem(db, boardId, { name: "share-a" });
    const a2 = await createItem(db, boardId, { name: "share-b" });
    const a = await attachShortcutStory(db, writer, { itemId: a1.id, url: url(5) }, "k", one(5, "Shared"));
    const b = await attachShortcutStory(db, writer, { itemId: a2.id, url: url(5) }, "k", one(5, "Shared"));
    expect(b.content.id).toBe(a.content.id);
    expect(b.link.id).not.toBe(a.link.id);
  });

  it("lets several stories be tracked by one item", async () => {
    const item = await createItem(db, boardId, { name: "many" });
    for (const n of [6, 7, 8]) {
      await attachShortcutStory(db, writer, { itemId: item.id, url: url(n) }, "k", one(n, `s${n}`));
    }
    const edges = await db.execute(
      sql`SELECT count(*)::int AS n FROM links WHERE from_id=${item.id}::uuid AND link_type=${SHORTCUT_LINK_TYPE}`,
    );
    expect((edges.rows[0] as { n: number }).n).toBe(3);
  });

  it("creates a reference-only row when no API key is configured", async () => {
    const item = await createItem(db, boardId, { name: "no-key" });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(9) }, null);
    expect(content.title).toBe(`sc-${sid(9)}`);
    expect(content.body).toBeNull();
  });

  it("creates a reference-only row when Shortcut is unreachable", async () => {
    const item = await createItem(db, boardId, { name: "dead-api" });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(10) }, "k", dead);
    expect(content.body).toBeNull();
  });

  it("never overwrites a good snapshot when a later fetch fails", async () => {
    const item = await createItem(db, boardId, { name: "keep-good" });
    await attachShortcutStory(db, writer, { itemId: item.id, url: url(11) }, "k", one(11, "Good", "Kept."));
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(11) }, "k", dead);
    expect(content.body).toBe(`${status}\nKept.`);
    expect(content.title).toBe(`sc-${sid(11)} — Good`);
  });

  it("enqueues an embed job but never a catalogue job", async () => {
    const item = await createItem(db, boardId, { name: "jobs" });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(12) }, "k", one(12, "J"));
    const jobs = await db.execute(sql`SELECT kind FROM jobs WHERE subject_id = ${content.id}::uuid`);
    const kinds = jobs.rows.map((r) => (r as { kind: string }).kind);
    expect(kinds).toContain("embed");
    expect(kinds).not.toContain("content_catalogue");
  });

  it("enqueues an item_context recompile, because 'tracks' is not context-exempt", async () => {
    const item = await createItem(db, boardId, { name: "recompile" });
    await attachShortcutStory(db, writer, { itemId: item.id, url: url(13) }, "k", one(13, "R"));
    const jobs = await db.execute(
      sql`SELECT count(*)::int AS n FROM jobs WHERE kind='item_context' AND subject_id=${item.id}::uuid`,
    );
    expect((jobs.rows[0] as { n: number }).n).toBe(1);
  });

  it("rejects a URL that isn't a Shortcut story", async () => {
    const item = await createItem(db, boardId, { name: "bad-url" });
    await expect(
      attachShortcutStory(db, writer, { itemId: item.id, url: "https://example.com/x" }, "k", dead),
    ).rejects.toBeInstanceOf(NotAShortcutUrlError);
  });
});

describe("refreshShortcutStories", () => {
  it("rewrites title, body and a renamed URL when the story moved", async () => {
    const item = await createItem(db, boardId, { name: "refresh" });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(20) }, "k", one(20, "Before", "Old body."));

    const moved = one(20, "After", "New body.", { slug: "acme-new", state: 3 });
    expect(await refreshShortcutStories(db, item.id, "k", moved)).toBe(1);

    const row = await rowById(content.id);
    expect(row!.body).toBe("Status: Done · updated 2026-08-10\nNew body.");
    expect(row!.title).toBe(`sc-${sid(20)} — After`);
    expect(row!.sourceUrl).toBe(url(20, "acme-new"));
  });

  for (const [n, call] of [
    [21, "story"],
    [23, "subTasks"],
  ] as const) {
    it(`keeps the cached row when the ${call} fetch fails`, async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const item = await createItem(db, boardId, { name: `refresh-dead-${call}` });
      const story = { id: sid(n), name: "Cached", description: "Cached body.", subTasks: [{ id: sid(n + 1), name: "Sub" }] };
      const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(n) }, "k", fakeShortcut([story]).fetchImpl);

      const broken = fakeShortcut([{ ...story, name: "Partial", subTasks: story.subTasks }], { [call]: true });
      expect(await refreshShortcutStories(db, item.id, "k", broken.fetchImpl)).toBe(0);

      const row = await rowById(content.id);
      expect(row!.body).toBe(content.body);
      expect(row!.body).toContain(`sc-${sid(n + 1)} — Sub`);
      expect(row!.title).toBe(`sc-${sid(n)} — Cached`);
    });
  }

  it("keeps the cached row when a 200 carries a malformed body", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const item = await createItem(db, boardId, { name: "refresh-malformed" });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(26) }, "k", one(26, "Cached"));
    const good = one(26, "Cached");
    const malformed = (async (u: unknown, init?: RequestInit) =>
      String(u).endsWith("/workflows")
        ? good(u as string, init)
        : { ok: true, status: 200, json: async () => ({ id: sid(26), workflow_state_id: 2 }) }) as unknown as typeof fetch;

    expect(await refreshShortcutStories(db, item.id, "k", malformed)).toBe(0);

    const row = await rowById(content.id);
    expect(row!.title).toBe(content.title);
    expect(row!.body).toBe(content.body);
  });

  it("is a no-op without an API key", async () => {
    const item = await createItem(db, boardId, { name: "refresh-nokey" });
    await attachShortcutStory(db, writer, { itemId: item.id, url: url(25) }, null);
    expect(await refreshShortcutStories(db, item.id, null)).toBe(0);
  });

  it("ignores connections that aren't tracked stories", async () => {
    const item = await createItem(db, boardId, { name: "refresh-other" });
    expect(await refreshShortcutStories(db, item.id, "k", dead)).toBe(0);
  });

  it("refreshes at most ten stories per call", async () => {
    const item = await createItem(db, boardId, { name: "refresh-bound" });
    const stories = Array.from({ length: 12 }, (_, i) => ({ id: sid(30 + i), name: "b" }));
    for (let i = 0; i < 12; i++) {
      await attachShortcutStory(db, writer, { itemId: item.id, url: url(30 + i) }, "k", fakeShortcut(stories).fetchImpl);
    }
    const fake = fakeShortcut(stories);
    expect(await refreshShortcutStories(db, item.id, "k", fake.fetchImpl)).toBe(10);
    expect(fake.calls.filter((c) => c.path.startsWith("/stories/"))).toHaveLength(10);
  });
});

describe("redaction holds", () => {
  const redact = (id: string) => redactEntity(db, "content", id, writer);
  const embedJobs = async (id: string) =>
    (await db.execute(sql`SELECT 1 FROM jobs WHERE kind='embed' AND subject_id=${id}::uuid`)).rows.length;

  async function tracked(n: number, name: string) {
    const item = await createItem(db, boardId, { name });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(n) }, "k", one(n, "Secret", "secret"));
    await db.execute(sql`DELETE FROM jobs WHERE subject_id=${content.id}::uuid`);
    return { item, id: content.id, title: content.title };
  }

  /** Answers like `inner`, after redacting the row: a redaction during the fetch. */
  const redactsFirst = (id: string, inner: typeof fetch) => {
    let done: Promise<unknown> | undefined;
    return (async (...args: Parameters<typeof fetch>) => {
      await (done ??= redact(id));
      return inner(...args);
    }) as typeof fetch;
  };

  async function expectScrubbed(id: string, title: string) {
    const row = await rowById(id);
    expect(row!.body).toBeNull();
    expect(row!.title).toBe(title);
    expect(await embedJobs(id)).toBe(0);
  }

  it("on attaching again", async () => {
    const t = await tracked(60, "redact-reattach");
    await redact(t.id);
    const { content } = await attachShortcutStory(db, writer, { itemId: t.item.id, url: url(60) }, "k", one(60, "New", "secret"));
    expect(content.id).toBe(t.id);
    expect(content.body).toBeNull();
    await expectScrubbed(t.id, t.title);
  });

  it("when it lands during a refresh fetch", async () => {
    const t = await tracked(61, "redact-refresh");
    const fetchImpl = redactsFirst(t.id, one(61, "New", "secret"));
    expect(await refreshShortcutStories(db, t.item.id, "k", fetchImpl)).toBe(0);
    await expectScrubbed(t.id, t.title);
  });

  it("when it lands during an attach fetch", async () => {
    const t = await tracked(62, "redact-attach");
    const fetchImpl = redactsFirst(t.id, one(62, "New", "secret"));
    const { content } = await attachShortcutStory(db, writer, { itemId: t.item.id, url: url(62) }, "k", fetchImpl);
    expect(content.body).toBeNull();
    await expectScrubbed(t.id, t.title);
  });

  it("when it lands between the attach's read and its write", async () => {
    const t = await tracked(63, "redact-race");
    const racing = new Proxy(db, {
      get(target, key) {
        if (key !== "transaction") return Reflect.get(target, key);
        return (fn: Parameters<typeof db.transaction>[0]) =>
          target.transaction((tx) => {
            const find = tx.query.contents.findFirst.bind(tx.query.contents);
            vi.spyOn(tx.query.contents, "findFirst").mockImplementationOnce((async (args: Parameters<typeof find>[0]) => {
              const row = await find(args);
              await redact(t.id);
              return row;
            }) as never);
            return fn(tx);
          });
      },
    });
    const { content } = await attachShortcutStory(racing, writer, { itemId: t.item.id, url: url(63) }, "k", one(63, "New", "secret"));
    expect(content.id).toBe(t.id);
    expect(content.body).toBeNull();
    await expectScrubbed(t.id, t.title);
  });
});

describe("detaching a tracked issue", () => {
  it("removes the edge, keeps the row, and enqueues a recompile", async () => {
    const item = await createItem(db, boardId, { name: "detach" });
    const { content } = await attachShortcutStory(db, writer, { itemId: item.id, url: url(40 + 10) }, "k", one(40 + 10, "Detach me"));
    await db.execute(sql`DELETE FROM jobs WHERE kind='item_context' AND subject_id=${item.id}::uuid`);

    await removeLink(db, { type: "item", id: item.id }, { type: "content", id: content.id }, writer);

    const edges = await db.execute(
      sql`SELECT count(*)::int AS n FROM links WHERE from_id=${item.id}::uuid AND to_id=${content.id}::uuid`,
    );
    expect((edges.rows[0] as { n: number }).n).toBe(0);
    expect(await db.query.contents.findFirst({ where: eq(contents.id, content.id) })).toBeTruthy();

    const jobs = await db.execute(
      sql`SELECT count(*)::int AS n FROM jobs WHERE kind='item_context' AND subject_id=${item.id}::uuid`,
    );
    expect((jobs.rows[0] as { n: number }).n).toBe(1);
  });
});
