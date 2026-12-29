// Tracked Shortcut stories (source_type='shortcut'). The attach/refresh behaviour
// is shared with Linear in core/tracked-issues.ts.
//
// A row's identity is (workspace, story id), not its URL: the workspace slug can
// be renamed. shortcut: one token means one Shortcut workspace; key by slug+id
// if that changes.

import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { contents } from "../db/schema.js";
import type { AuthedClient } from "./auth.js";
import { canonicalShortcutUrl, fetchShortcutStory, parseShortcutStoryUrl, renderShortcutStory } from "./shortcut.js";
import { attachTrackedIssue, refreshTrackedIssues, TRACKS_LINK_TYPE, type IssueSource } from "./tracked-issues.js";

export const SHORTCUT_LINK_TYPE = TRACKS_LINK_TYPE;

export class NotAShortcutUrlError extends Error {
  constructor(url: string) {
    super(`"${url}" is not a Shortcut story URL`);
    this.name = "NotAShortcutUrlError";
  }
}

export const shortcutSource: IssueSource = {
  sourceType: "shortcut",
  parse(url) {
    const canonical = canonicalShortcutUrl(url);
    return canonical ? { url: canonical, reference: `sc-${parseShortcutStoryUrl(canonical)}` } : null;
  },
  // Same expression as contents_shortcut_ref_uq.
  sameRow: (url) => sql`substring(${contents.sourceUrl} from '/story/([0-9]+)') = ${String(parseShortcutStoryUrl(url))}`,
  async snapshot(url, apiKey, fetchImpl) {
    const id = parseShortcutStoryUrl(url);
    if (id === null) return null;
    const story = await fetchShortcutStory(id, apiKey, fetchImpl);
    if (!story) return null;
    const current = story.appUrl ? canonicalShortcutUrl(story.appUrl) : null;
    return { title: `sc-${id} — ${story.name}`, body: renderShortcutStory(story), url: current ?? undefined };
  },
  notAUrl: (url) => new NotAShortcutUrlError(url),
};

export const attachShortcutStory = (
  db: Db,
  client: AuthedClient,
  input: { itemId: string; url: string },
  apiKey: string | null,
  fetchImpl: typeof fetch = fetch,
) => attachTrackedIssue(db, client, shortcutSource, input, apiKey, fetchImpl);

export const refreshShortcutStories = (db: Db, itemId: string, apiKey: string | null, fetchImpl: typeof fetch = fetch) =>
  refreshTrackedIssues(db, itemId, shortcutSource, apiKey, fetchImpl);
