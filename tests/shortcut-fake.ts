// An in-memory stand-in for the three Shortcut endpoints the integration reads.

export type FakeStory = {
  id: number;
  name: string;
  description?: string;
  state?: number;
  slug?: string;
  subTasks?: FakeStory[];
};

export const WORKFLOWS = [
  {
    states: [
      { id: 1, name: "To Do" },
      { id: 2, name: "In Progress" },
      { id: 3, name: "Done" },
    ],
  },
];

const wire = (s: FakeStory) => ({
  id: s.id,
  name: s.name,
  description: s.description ?? "",
  workflow_state_id: s.state ?? 2,
  updated_at: "2026-08-10T00:00:00Z",
  app_url: `https://app.shortcut.com/${s.slug ?? "acme"}/story/${s.id}/some-title`,
  sub_task_story_ids: (s.subTasks ?? []).map((t) => t.id),
});

// The real sub-task list has no `description` key, although the spec lists it.
const slim = (s: FakeStory) => {
  const { description: _omitted, ...rest } = wire(s);
  return rest;
};

const reply = (payload: unknown, status = 200) => ({ ok: status < 300, status, json: async () => payload });

export function fakeShortcut(
  stories: FakeStory[],
  fail: { story?: boolean; subTasks?: boolean; workflows?: boolean } = {},
) {
  const calls: { path: string; token: string | undefined }[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const path = String(url).replace("https://api.app.shortcut.com/api/v3", "");
    calls.push({ path, token: (init?.headers as Record<string, string> | undefined)?.["Shortcut-Token"] });
    if (path === "/workflows") return fail.workflows ? reply({}, 500) : reply(WORKFLOWS);
    const m = path.match(/^\/stories\/(\d+)(\/sub-tasks)?$/);
    const story = stories.find((s) => s.id === Number(m?.[1]));
    if (!story) return reply({}, 404);
    if (m![2]) return fail.subTasks ? reply({}, 500) : reply((story.subTasks ?? []).map(slim));
    return fail.story ? reply({}, 500) : reply(wire(story));
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

export const dead: typeof fetch = (async () => {
  throw new Error("network down");
}) as unknown as typeof fetch;
