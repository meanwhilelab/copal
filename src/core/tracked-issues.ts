// Linear and Shortcut are both supported issue sources. Shortcut was added beside Linear, not in place of it; changes to issue tracking must keep both working and tested.
//
// A tracked issue is a `content` row joined to an item by a 'tracks' edge, so any
// number of them can hang off one item and each is searchable, embeddable and
// visible in Connections like everything else. The row is a cache: attach fills
// it, every item_context compile refreshes it, and a failed fetch always leaves
// the last good snapshot in place rather than blanking it.

import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { boards, contents, items } from "../db/schema.js";
import { recordEvent } from "./audit.js";
import type { AuthedClient } from "./auth.js";
import { NotFoundError } from "./errors.js";
import { enqueueEmbed } from "./jobs.js";
import { linkItems } from "./links.js";

export type IssueSourceType = "linear" | "shortcut";

/** A source is offered when its API key is set, or when neither is (keyless
 *  reference-only tracking). Existing rows stay readable whatever the settings. */
export function isIssueSourceOffered(source: IssueSourceType): boolean {
  const { linear, shortcut } = config.capture;
  return Boolean(config.capture[source].apiKey) || (!linear.apiKey && !shortcut.apiKey);
}

/** Deliberately NOT in CONTEXT_EXEMPT_LINK_TYPES (links.ts): attaching or
 *  detaching a tracked issue must recompile the item's context. */
export const TRACKS_LINK_TYPE = "tracks";

/** How many tracked issues of one source a compile refreshes. An item tracking
 *  more rotates through them across compiles (oldest updated_at first). */
const REFRESH_PER_COMPILE = 10;

/** A successful fetch. `url` is set when the source reports the current one. */
export type Snapshot = { title: string; body: string | null; url?: string };

export type IssueSource = {
  sourceType: IssueSourceType;
  /** Canonical URL and the title to use without a snapshot; null when the URL isn't this source's. */
  parse(url: string): { url: string; reference: string } | null;
  /** Which existing row is this issue. */
  sameRow(canonicalUrl: string): SQL;
  /** Fetch and render, or null when the fetch failed. */
  snapshot(canonicalUrl: string, apiKey: string, fetchImpl: typeof fetch): Promise<Snapshot | null>;
  notAUrl(url: string): Error;
};

/**
 * Track an issue from an item. Idempotent on both halves: the content row is
 * unique per source (see db/schema.ts) and the edge by links_edge_uq, so
 * attaching twice — or from a second item — reuses what's there. Never fails
 * because the source is down: without a snapshot the row is created
 * reference-only and the next refresh fills it in.
 */
export async function attachTrackedIssue(
  db: Db,
  client: AuthedClient,
  source: IssueSource,
  input: { itemId: string; url: string },
  apiKey: string | null,
  fetchImpl: typeof fetch,
) {
  const parsed = source.parse(input.url);
  if (!parsed) throw source.notAUrl(input.url);
  const { sourceType } = source;

  const item = await db.query.items.findFirst({ where: eq(items.id, input.itemId) });
  if (!item) throw new NotFoundError(`item ${input.itemId}`);
  const board = await db.query.boards.findFirst({ where: eq(boards.id, item.boardId) });
  if (!board) throw new NotFoundError(`board ${item.boardId}`);

  const snap = apiKey ? await source.snapshot(parsed.url, apiKey, fetchImpl) : null;
  const sourceUrl = snap?.url ?? parsed.url;

  const content = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(contents)
      .values({
        workspaceId: board.workspaceId,
        title: snap?.title ?? parsed.reference,
        sourceType,
        sourceUrl,
        body: snap?.body ?? null,
        createdByClientId: client.id,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted) {
      await recordEvent(tx as unknown as Db, client, {
        action: "create",
        entityType: "content",
        entityId: inserted.id,
        detail: { title: inserted.title, sourceType, workspaceId: board.workspaceId },
      });
      return inserted;
    }

    // Already tracked (by this item or another). Refresh it if — and only if —
    // this fetch actually produced something; a failure must never blank it.
    const existing = (await tx.query.contents.findFirst({
      where: and(
        eq(contents.workspaceId, board.workspaceId),
        eq(contents.sourceType, sourceType),
        source.sameRow(parsed.url),
      ),
    }))!;
    // Redaction is permanent: a redacted row is never written again.
    if (!snap || existing.redactedAt) return existing;
    const [updated] = await tx
      .update(contents)
      .set({ title: snap.title, body: snap.body, sourceUrl, updatedAt: new Date() })
      .where(and(eq(contents.id, existing.id), isNull(contents.redactedAt)))
      .returning();
    // No row: redacted since the read above.
    return updated ?? (await tx.query.contents.findFirst({ where: eq(contents.id, existing.id) }))!;
  });

  // No content_catalogue job: a catalogue summary would shadow this body in
  // resolveEmbedText and the compile would read a stale one-liner.
  if (!content.redactedAt) await enqueueEmbed(db, "content", content.id);

  // linkItems enqueues the item_context recompile ('tracks' is not exempt).
  const { link } = await linkItems(
    db,
    {
      fromType: "item",
      fromId: item.id,
      toType: "content",
      toId: content.id,
      linkType: TRACKS_LINK_TYPE,
      createdByClientId: client.id,
    },
    client,
  );

  return { content, link };
}

type TrackedRow = { id: string; source_url: string; title: string; body: string | null };

/**
 * Re-fetch one source's issues tracked by this item, oldest-refreshed first.
 * Bounded per compile; `updated_at` is bumped on every successful fetch so an
 * item tracking more than the bound rotates through them instead of starving the
 * tail. Returns the number of rows refreshed. A source without a key is skipped.
 */
export async function refreshTrackedIssues(
  db: Db,
  itemId: string,
  source: IssueSource,
  apiKey: string | null,
  fetchImpl: typeof fetch,
): Promise<number> {
  if (!apiKey) return 0;

  const tracked = (
    await db.execute(sql`
      SELECT c.id, c.source_url, c.title, c.body
        FROM contents c
        JOIN links l ON l.to_type='content' AND l.to_id=c.id
                    AND l.from_type='item' AND l.from_id=${itemId}::uuid
                    AND l.link_type=${TRACKS_LINK_TYPE}
       WHERE c.source_type=${source.sourceType} AND c.redacted_at IS NULL
       ORDER BY c.updated_at ASC
       LIMIT ${REFRESH_PER_COMPILE}`)
  ).rows as unknown as TrackedRow[];

  const results = await Promise.all(
    tracked.map(async (row) => {
      const snap = await source.snapshot(row.source_url, apiKey, fetchImpl);
      if (!snap) return false; // keep the cache
      const changed = snap.title !== row.title || snap.body !== row.body;
      const written = await db
        .update(contents)
        .set({ title: snap.title, body: snap.body, sourceUrl: snap.url, updatedAt: new Date() })
        .where(and(eq(contents.id, row.id), isNull(contents.redactedAt)))
        .returning({ id: contents.id });
      if (!written.length) return false; // redacted during the fetch
      // Re-embed only when the text actually moved.
      if (changed) await enqueueEmbed(db, "content", row.id);
      return true;
    }),
  );

  return results.filter(Boolean).length;
}
