// Shortcut story enrichment (optional, SHORTCUT_API_KEY-gated), the sibling of
// core/linear.ts: a tracked story is fetched with its sub-tasks and rendered to
// the text stored on its `content` row (see core/shortcut-stories.ts). Nothing
// here throws: a failed fetch only leaves the last good snapshot in place.

import { statusLine } from "./issue-status.js";

const API_BASE = "https://api.app.shortcut.com/api/v3";
const STORY_PATH_RE = /^\/([^/]+)\/story\/(\d+)(?:\/.*)?$/;
const WORKFLOW_TTL_MS = 10 * 60_000;

function splitStoryUrl(url: string): { slug: string; id: number } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.hostname.toLowerCase() !== "app.shortcut.com") return null;
  const m = parsed.pathname.match(STORY_PATH_RE);
  const id = Number(m?.[2]);
  return m && Number.isSafeInteger(id) ? { slug: m[1]!, id } : null;
}

/** The numeric story id of an app.shortcut.com story URL, or null. */
export function parseShortcutStoryUrl(url: string): number | null {
  return splitStoryUrl(url)?.id ?? null;
}

/** The URL without title slug or query. The workspace slug is kept for the link,
 *  but is not part of a story's identity: it can be renamed. */
export function canonicalShortcutUrl(url: string): string | null {
  const parts = splitStoryUrl(url);
  return parts ? `https://app.shortcut.com/${parts.slug}/story/${parts.id}` : null;
}

export type ShortcutTask = {
  id: number;
  name: string;
  state: string;
  updatedAt: string | null;
};

export type ShortcutStory = ShortcutTask & {
  description: string | null;
  appUrl: string | null;
  subTasks: ShortcutTask[];
};

type ApiStory = {
  id: number;
  name: string;
  description?: string | null;
  workflow_state_id: number;
  updated_at?: string | null;
  app_url?: string | null;
  sub_task_story_ids?: number[];
};

type ApiWorkflow = { states: { id: number; name: string }[] };

let workflowCache: { at: number; names: Map<number, string> } | null = null;

export function clearWorkflowCache(): void {
  workflowCache = null;
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** Fetch a story, its sub-tasks and its state names. Returns null if any call
 *  fails or times out (5s overall): a partial tree must not overwrite a good
 *  snapshot. `fetchImpl` is injectable for tests. */
export async function fetchShortcutStory(
  id: number,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ShortcutStory | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetchImpl(`${API_BASE}${path}`, {
      headers: { "Shortcut-Token": apiKey },
      signal: controller.signal,
    });
    if (!res.ok) throw new HttpError(res.status);
    return (await res.json()) as T;
  };
  try {
    const story = await get<ApiStory>(`/stories/${id}`);
    if (typeof story.name !== "string") throw new Error("unexpected response");
    const subTasks = story.sub_task_story_ids?.length ? await get<ApiStory[]>(`/stories/${id}/sub-tasks`) : [];

    const wanted = [story, ...subTasks].map((s) => s.workflow_state_id);
    let names = workflowCache && Date.now() - workflowCache.at < WORKFLOW_TTL_MS ? workflowCache.names : null;
    if (!names || !wanted.every((s) => names!.has(s))) {
      const workflows = await get<ApiWorkflow[]>("/workflows");
      names = new Map(workflows.flatMap((w) => w.states.map((s) => [s.id, s.name] as const)));
      workflowCache = { at: Date.now(), names };
    }
    const stateNames = names;

    const toTask = (s: ApiStory): ShortcutTask => ({
      id: s.id,
      name: s.name,
      state: stateNames.get(s.workflow_state_id) ?? "unknown",
      updatedAt: s.updated_at ?? null,
    });
    return {
      ...toTask(story),
      description: story.description ?? null,
      appUrl: story.app_url ?? null,
      subTasks: subTasks.map(toTask),
    };
  } catch (err) {
    // Status and id only: an error message could carry request headers.
    const status = err instanceof HttpError ? err.status : "none";
    console.warn(`shortcut: fetch failed for story ${id} (status ${status})`);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

const STORY_DESC_CAP = 2000;
export const SHORTCUT_MAX_NODES = 50;
export const SHORTCUT_BODY_CAP = 12_000;

const updated = (at: string | null) => (at ? ` · updated ${at.slice(0, 10)}` : "");

/** The text stored in contents.body: status, description, then a one-level
 *  sub-task outline. Sub-tasks carry no description because the API's sub-task
 *  list omits it (its spec says otherwise). Both caps announce themselves. */
export function renderShortcutStory(story: ShortcutStory): string {
  const shown = story.subTasks.slice(0, SHORTCUT_MAX_NODES - 1); // the story itself is a node
  const lines = shown.map((t) => `└─ sc-${t.id} — ${t.name} [${t.state}]${updated(t.updatedAt)}`);
  const omitted = story.subTasks.length - shown.length;
  if (omitted > 0) lines.push(`… ${omitted} further sub-tasks not shown`);
  const body = [
    statusLine(story.state, story.updatedAt),
    story.description?.trim() ? story.description.slice(0, STORY_DESC_CAP) : "(no description)",
    ...lines,
  ].join("\n");
  return body.length > SHORTCUT_BODY_CAP ? `${body.slice(0, SHORTCUT_BODY_CAP)}\n… truncated` : body;
}
