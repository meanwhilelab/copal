import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { config } from "../src/config.js";
import { db, pool } from "../src/db/client.js";
import { apiClients, boards, contents, workspaces } from "../src/db/schema.js";
import { generateToken, hashToken, type AuthedClient } from "../src/core/auth.js";
import { createItem } from "../src/core/items.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { buildApp } from "../src/rest/server.js";
import { fakeShortcut } from "./shortcut-fake.js";

const token = generateToken();
let writer: AuthedClient;
let app: Awaited<ReturnType<typeof buildApp>>;
const original = [config.capture.linear.apiKey, config.capture.shortcut.apiKey];

beforeAll(async () => {
  const [w] = await db
    .insert(apiClients)
    .values({ name: `src-writer-${randomUUID().slice(0, 8)}`, tokenHash: hashToken(token), scopes: ["read", "write"] })
    .returning();
  writer = { id: w!.id, name: w!.name, scopes: w!.scopes };
  app = await buildApp(db);
});

afterEach(() => {
  vi.unstubAllGlobals();
  [config.capture.linear.apiKey, config.capture.shortcut.apiKey] = original;
});

afterAll(async () => {
  await app.close();
  await db.delete(apiClients).where(eq(apiClients.id, writer.id));
  await pool.end();
});

async function tools() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([buildMcpServer(db, writer).connect(a), client.connect(b)]);
  const names = (await client.listTools()).tools.map((t) => t.name);
  await client.close();
  return names;
}

// A URL of neither source, so an offered route answers its own 400 and nothing is fetched.
const post = async (route: "linear" | "shortcut") => {
  const res = await app.inject({
    method: "POST",
    url: `/api/v1/items/${randomUUID()}/${route}`,
    headers: { authorization: `Bearer ${token}` },
    payload: { url: "https://example.com/nope" },
  });
  expect(res.statusCode).toBe(400);
  return res.json().error as string;
};

describe("which issue sources are offered", () => {
  for (const [name, linear, shortcut, offered] of [
    ["only the Shortcut key", undefined, "s", { linear: false, shortcut: true }],
    ["only the Linear key", "l", undefined, { linear: true, shortcut: false }],
    ["both keys", "l", "s", { linear: true, shortcut: true }],
    ["no keys", undefined, undefined, { linear: true, shortcut: true }],
  ] as const) {
    it(`with ${name}`, async () => {
      config.capture.linear.apiKey = linear;
      config.capture.shortcut.apiKey = shortcut;

      const names = await tools();
      expect(names.includes("link_linear_issue")).toBe(offered.linear);
      expect(names.includes("link_shortcut_story")).toBe(offered.shortcut);

      expect(await post("linear")).toContain(offered.linear ? "is not a Linear issue URL" : "Linear is not configured on this server");
      expect(await post("shortcut")).toContain(
        offered.shortcut ? "is not a Shortcut story URL" : "Shortcut is not configured on this server",
      );
    });
  }
});

describe("attaching a Shortcut story with the key set", () => {
  let boardId: string;
  const storyId = 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
  const storyUrl = (n: number) => `https://app.shortcut.com/acme/story/${storyId + n}`;
  const body = "Status: In Progress · updated 2026-08-10\nFetched.";

  beforeAll(async () => {
    const ws = await db.query.workspaces.findFirst({ where: eq(workspaces.slug, "personal") });
    const [b] = await db
      .insert(boards)
      .values({ workspaceId: ws!.id, name: `src-${randomUUID().slice(0, 8)}`, statusSet: [{ key: "todo", label: "Todo" }], laneSet: [] })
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
  });

  // Sets the key and fakes Shortcut for one attach; afterEach restores both.
  async function arrange(n: number) {
    config.capture.shortcut.apiKey = "k";
    vi.stubGlobal("fetch", fakeShortcut([{ id: storyId + n, name: "Wired", description: "Fetched." }]).fetchImpl);
    return createItem(db, boardId, { name: `wired-${n}` });
  }

  it("over REST", async () => {
    const item = await arrange(1);
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/items/${item.id}/shortcut`,
      headers: { authorization: `Bearer ${token}` },
      payload: { url: storyUrl(1) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().content.body).toBe(body);
  });

  it("over MCP", async () => {
    const item = await arrange(2);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([buildMcpServer(db, writer).connect(a), client.connect(b)]);
    const res = await client.callTool({ name: "link_shortcut_story", arguments: { item_id: item.id, url: storyUrl(2) } });
    await client.close();
    expect(res.isError).toBeFalsy();
    const row = await db.query.contents.findFirst({ where: eq(contents.sourceUrl, storyUrl(2)) });
    expect(row!.body).toBe(body);
  });
});
