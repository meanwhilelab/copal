// Tracked Linear issues (source_type='linear'). The attach/refresh behaviour is
// shared with Shortcut in core/tracked-issues.ts.

import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { contents } from "../db/schema.js";
import type { AuthedClient } from "./auth.js";
import { canonicalLinearUrl, fetchLinearIssueTree, parseLinearIssueUrl, renderLinearIssueTree } from "./linear.js";
import { attachTrackedIssue, refreshTrackedIssues, TRACKS_LINK_TYPE, type IssueSource } from "./tracked-issues.js";

export const LINEAR_LINK_TYPE = TRACKS_LINK_TYPE;

export class NotALinearUrlError extends Error {
  constructor(url: string) {
    super(`"${url}" is not a Linear issue URL`);
    this.name = "NotALinearUrlError";
  }
}

export const linearSource: IssueSource = {
  sourceType: "linear",
  parse(url) {
    const canonical = canonicalLinearUrl(url);
    return canonical ? { url: canonical, reference: parseLinearIssueUrl(canonical)! } : null;
  },
  // contents_linear_ref_uq: the canonical URL is the identity.
  sameRow: (url) => eq(contents.sourceUrl, url),
  async snapshot(url, apiKey, fetchImpl) {
    const identifier = parseLinearIssueUrl(url);
    if (!identifier) return null;
    const tree = await fetchLinearIssueTree(identifier, apiKey, fetchImpl);
    return tree ? { title: `${tree.identifier} — ${tree.title}`, body: renderLinearIssueTree(tree) } : null;
  },
  notAUrl: (url) => new NotALinearUrlError(url),
};

export const attachLinearIssue = (
  db: Db,
  client: AuthedClient,
  input: { itemId: string; url: string },
  apiKey: string | null,
  fetchImpl: typeof fetch = fetch,
) => attachTrackedIssue(db, client, linearSource, input, apiKey, fetchImpl);

export const refreshLinearIssues = (db: Db, itemId: string, apiKey: string | null, fetchImpl: typeof fetch = fetch) =>
  refreshTrackedIssues(db, itemId, linearSource, apiKey, fetchImpl);
