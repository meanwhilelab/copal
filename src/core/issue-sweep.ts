// The daily refresh: an issue that moves in Linear or Shortcut reaches Copal
// even when nobody touches an item that tracks it.

import type { FastifyBaseLogger } from "fastify";
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { linearSource } from "./linear-issues.js";
import { shortcutSource } from "./shortcut-stories.js";
import { refreshAllOfSource, type IssueSourceType, type SweepCounts } from "./tracked-issues.js";

/** Refresh every tracked issue of each source that has a key, one at a time. */
export async function refreshAllTrackedIssues(
  db: Db,
  keys: Record<IssueSourceType, string | null>,
  fetchImpl: typeof fetch = fetch,
  pauseMs: number = config.capture.issueSweep.pauseMs,
) {
  const result: Partial<Record<IssueSourceType, SweepCounts>> = {};
  for (const source of [linearSource, shortcutSource]) {
    const apiKey = keys[source.sourceType];
    if (apiKey) result[source.sourceType] = await refreshAllOfSource(db, source, apiKey, fetchImpl, pauseMs);
  }
  return result;
}

/** Sweep now and then daily. Does nothing when no source has a key. */
export function startIssueSweep(
  db: Db,
  keys: Record<IssueSourceType, string | null>,
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error">,
  run: typeof refreshAllTrackedIssues = refreshAllTrackedIssues,
) {
  if (!keys.linear && !keys.shortcut) return;
  const sweep = async () => {
    try {
      const counts = await run(db, keys);
      const failed = Object.values(counts).some((c) => c.failed > 0);
      log[failed ? "warn" : "info"](counts, "tracked issue sweep");
    } catch (err) {
      log.error(err, "tracked issue sweep failed");
    }
  };
  void sweep();
  setInterval(sweep, config.capture.issueSweep.intervalMs).unref();
}
