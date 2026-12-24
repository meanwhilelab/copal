import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { ideas, links, proposals } from "../db/schema.js";
import { recordEvent } from "./audit.js";
import type { AuthedClient } from "./auth.js";
import { sessionTitleSql } from "./display.js";
import { NotFoundError } from "./errors.js";
import { enqueueItemContext } from "./jobs.js";
import { labelDerived } from "./provenance.js";
import { AUTO_LINK_TYPE, sinkEntity } from "./links.js";

export type ProposalKind = "link" | "merge" | "resurrect";

/** Insert a Librarian proposal (deduped by the unique edge index). */
export async function createProposal(
  db: Db,
  p: {
    kind: ProposalKind;
    fromType: string;
    fromId: string;
    toType?: string | null;
    toId?: string | null;
    score?: number;
    rationale?: string;
    suggestedLinkType?: string;
  },
) {
  await db
    .insert(proposals)
    .values({
      kind: p.kind,
      fromType: p.fromType,
      fromId: p.fromId,
      toType: p.toType ?? null,
      toId: p.toId ?? null,
      score: p.score,
      rationale: p.rationale,
      suggestedLinkType: p.suggestedLinkType,
    })
    .onConflictDoNothing();
}

/** Pending proposals with both entities' titles, rationale provenance-labelled. */
export async function listProposals(db: Db) {
  const rows = (
    await db.execute(sql`
      SELECT p.id, p.kind, p.from_type, p.from_id, p.to_type, p.to_id, p.score,
             p.rationale, p.suggested_link_type, p.created_at,
             coalesce(ai.title, ait.name, ac.title, ${sql.raw(sessionTitleSql("asess"))}) AS from_title,
             coalesce(bi.title, bit.name, bc.title, ${sql.raw(sessionTitleSql("bsess"))}) AS to_title,
             coalesce(ai.sunk_at, ait.sunk_at, ac.sunk_at) IS NOT NULL AS from_sunk,
             coalesce(bi.sunk_at, bit.sunk_at, bc.sunk_at) IS NOT NULL AS to_sunk
      FROM proposals p
      LEFT JOIN ideas ai     ON p.from_type='idea'    AND ai.id=p.from_id
      LEFT JOIN items ait    ON p.from_type='item'    AND ait.id=p.from_id
      LEFT JOIN contents ac  ON p.from_type='content' AND ac.id=p.from_id
      LEFT JOIN sessions asess ON p.from_type='session' AND asess.id=p.from_id
      LEFT JOIN ideas bi     ON p.to_type='idea'    AND bi.id=p.to_id
      LEFT JOIN items bit    ON p.to_type='item'    AND bit.id=p.to_id
      LEFT JOIN contents bc  ON p.to_type='content' AND bc.id=p.to_id
      LEFT JOIN sessions bsess ON p.to_type='session' AND bsess.id=p.to_id
      WHERE p.status='pending'
      ORDER BY p.score DESC NULLS LAST, p.created_at DESC
      LIMIT 100`)
  ).rows as Record<string, unknown>[];
  return rows.map((r) => ({
    ...r,
    rationale: r.rationale ? labelDerived(String(r.rationale), "machine-summary") : null,
  }));
}

export type Pair = { aType: string; aId: string; bType: string; bId: string };

/** Matches rows joining the pair in either direction (links and proposals share the columns). */
const joins = (p: Pair) => sql`(
  (from_type=${p.aType} AND from_id=${p.aId}::uuid AND to_type=${p.bType} AND to_id=${p.bId}::uuid)
  OR (from_type=${p.bType} AND from_id=${p.bId}::uuid AND to_type=${p.aType} AND to_id=${p.aId}::uuid))`;

const itemIds = (p: Pair) => [
  ...(p.aType === "item" ? [p.aId] : []),
  ...(p.bType === "item" ? [p.bId] : []),
];

/**
 * The model said yes: connect the pair, with its reason on the link. A pair that is
 * already linked is left as it is (an earlier automatic link gets the new reason),
 * and a pair a person dismissed stays apart. The `accepted` proposal row is the
 * record of the decision, and stops a link a person later removes from coming back.
 * Returns the items whose context must be recompiled.
 */
export async function connectPair(db: Db, p: Pair, score: number | undefined, rationale: string): Promise<string[]> {
  return db.transaction(async (tx) => {
    const run = async (q: ReturnType<typeof sql>) => (await tx.execute(q)).rows as Record<string, unknown>[];
    const known = await run(sql`SELECT id, status FROM proposals WHERE kind='link' AND ${joins(p)} FOR UPDATE`);
    if (known.some((r) => r.status === "dismissed")) return [];
    if (known.length > 0)
      await run(sql`UPDATE proposals SET status='accepted', rationale=${rationale}, updated_at=now()
                    WHERE kind='link' AND ${joins(p)}`);
    else
      await tx.insert(proposals).values({
        kind: "link", fromType: p.aType, fromId: p.aId, toType: p.bType, toId: p.bId,
        score, rationale, suggestedLinkType: AUTO_LINK_TYPE, status: "accepted",
      });

    const linked = await run(sql`SELECT link_type FROM links WHERE ${joins(p)}`);
    if (linked.length > 0) {
      await run(sql`UPDATE links SET note=${rationale} WHERE link_type=${AUTO_LINK_TYPE} AND ${joins(p)}`);
      return linked.some((l) => l.link_type === AUTO_LINK_TYPE) ? itemIds(p) : [];
    }
    const [link] = await tx
      .insert(links)
      .values({ fromType: p.aType, fromId: p.aId, toType: p.bType, toId: p.bId, linkType: AUTO_LINK_TYPE, note: rationale })
      .returning();
    await recordEvent(tx as unknown as Db, null, {
      action: "link",
      entityType: "link",
      entityId: link!.id,
      detail: { from: { type: p.aType, id: p.aId }, to: { type: p.bType, id: p.bId }, linkType: AUTO_LINK_TYPE },
    });
    return itemIds(p);
  });
}

/**
 * The model said no: remove the pair's automatic link, if any. Declared links are
 * never touched. An open or accepted proposal becomes `rejected`, which (unlike
 * `dismissed`) lets the pair be judged again if either text changes.
 */
export async function rejectPair(db: Db, p: Pair): Promise<string[]> {
  return db.transaction(async (tx) => {
    const run = async (q: ReturnType<typeof sql>) => (await tx.execute(q)).rows;
    const removed = await run(sql`DELETE FROM links WHERE link_type=${AUTO_LINK_TYPE} AND ${joins(p)} RETURNING id`);
    await run(sql`UPDATE proposals SET status='rejected', updated_at=now()
                  WHERE kind='link' AND status IN ('pending', 'accepted') AND ${joins(p)}
                    AND NOT EXISTS (SELECT 1 FROM links WHERE ${joins(p)})`);
    if (removed.length === 0) return [];
    await recordEvent(tx as unknown as Db, null, {
      action: "unlink",
      entityType: "link",
      detail: { a: { type: p.aType, id: p.aId }, b: { type: p.bType, id: p.bId } },
    });
    return itemIds(p);
  });
}

/**
 * Accept a proposal — where a person turns a discovered connection into a
 * declared fact (connectPair makes the Librarian's own, separately typed ones):
 *  - link:      create a declared link between the two entities
 *  - merge:     sink the `to` entity (the duplicate) + link it duplicate_of the `from`
 *  - resurrect: un-sink the `from` idea (bring it back to the foreground)
 */
export async function acceptProposal(db: Db, id: string, client: AuthedClient) {
  const p = await db.query.proposals.findFirst({ where: eq(proposals.id, id) });
  if (!p) throw new NotFoundError(`proposal ${id}`);
  if (p.status !== "pending") return { id, status: p.status, noop: true };

  await db.transaction(async (tx) => {
    if (p.kind === "link" && p.toType && p.toId) {
      const linkType = p.suggestedLinkType ?? "connected";
      const ins = await tx
        .insert(links)
        .values({
          fromType: p.fromType,
          fromId: p.fromId,
          toType: p.toType,
          toId: p.toId,
          linkType,
          createdByClientId: client.id,
        })
        .onConflictDoNothing()
        .returning();
      if (ins.length > 0) {
        if (p.fromType === "item") await enqueueItemContext(tx as unknown as Db, p.fromId);
        if (p.toType === "item") await enqueueItemContext(tx as unknown as Db, p.toId);
      }
      await recordEvent(tx as unknown as Db, client, {
        action: "link",
        entityType: "link",
        detail: {
          from: { type: p.fromType, id: p.fromId },
          to: { type: p.toType, id: p.toId },
          linkType,
          proposalId: id,
        },
      });
    } else if (p.kind === "merge" && p.toType && p.toId) {
      // sinkEntity already records its own 'sink' event (attributed to the
      // accepting client); this records the resulting merge fact (the
      // duplicate_of edge) as a distinct event.
      await sinkEntity(tx as unknown as Db, p.toType, p.toId, client);
      await tx
        .insert(links)
        .values({
          fromType: p.toType,
          fromId: p.toId,
          toType: p.fromType,
          toId: p.fromId,
          linkType: "duplicate_of",
          createdByClientId: client.id,
        })
        .onConflictDoNothing();
      await recordEvent(tx as unknown as Db, client, {
        action: "merge",
        entityType: p.toType as "board" | "item" | "idea" | "session" | "content",
        entityId: p.toId,
        detail: { mergedInto: { type: p.fromType, id: p.fromId }, proposalId: id },
      });
    } else if (p.kind === "resurrect" && p.fromType === "idea") {
      await tx.update(ideas).set({ sunkAt: null }).where(eq(ideas.id, p.fromId));
      await recordEvent(tx as unknown as Db, client, {
        action: "unsink",
        entityType: "idea",
        entityId: p.fromId,
        detail: { proposalId: id },
      });
    }
    await tx
      .update(proposals)
      .set({ status: "accepted", updatedAt: new Date() })
      .where(eq(proposals.id, id));
  });
  return { id, status: "accepted" };
}

export async function dismissProposal(db: Db, id: string, actor?: AuthedClient | null) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(proposals)
      .set({ status: "dismissed", updatedAt: new Date() })
      .where(eq(proposals.id, id))
      .returning({
        id: proposals.id,
        kind: proposals.kind,
        fromType: proposals.fromType,
        fromId: proposals.fromId,
        toType: proposals.toType,
        toId: proposals.toId,
      });
    if (!row) throw new NotFoundError(`proposal ${id}`);
    await recordEvent(tx as unknown as Db, actor ?? null, {
      action: "dismiss",
      entityType: "proposal",
      entityId: id,
      detail: { kind: row.kind, from: { type: row.fromType, id: row.fromId }, to: { type: row.toType, id: row.toId } },
    });
    return { id, status: "dismissed" };
  });
}
