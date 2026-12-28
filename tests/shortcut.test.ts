import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalShortcutUrl,
  clearWorkflowCache,
  fetchShortcutStory,
  parseShortcutStoryUrl,
  renderShortcutStory,
  SHORTCUT_MAX_NODES,
  type ShortcutStory,
  type ShortcutTask,
} from "../src/core/shortcut.js";
import { dead, fakeShortcut } from "./shortcut-fake.js";

const base = "https://app.shortcut.com/acme/story/123";

beforeEach(() => clearWorkflowCache());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("parseShortcutStoryUrl", () => {
  it("extracts the numeric id, with or without title slug, slash or query", () => {
    for (const url of [base, `${base}/`, `${base}/ship-the-thing`, `${base}/ship-the-thing?foo=bar`, `${base}?a=1`]) {
      expect(parseShortcutStoryUrl(url)).toBe(123);
    }
    expect(parseShortcutStoryUrl("https://APP.SHORTCUT.COM/acme/story/123")).toBe(123);
  });

  it("returns null for anything that isn't a Shortcut story URL", () => {
    for (const url of [
      "https://example.com/acme/story/123",
      "https://app.shortcut.com/acme/epic/123",
      "https://app.shortcut.com/acme/story/abc",
      "https://app.shortcut.com/acme/story/123abc",
      "https://app.shortcut.com/story/123",
      "not a url",
      "",
    ]) {
      expect(parseShortcutStoryUrl(url)).toBeNull();
    }
  });
});

describe("canonicalShortcutUrl", () => {
  it("strips the title slug and query, keeping the workspace slug", () => {
    expect(canonicalShortcutUrl(`${base}/ship-it?x=1`)).toBe(base);
    expect(canonicalShortcutUrl("https://app.shortcut.com/other/story/123/")).toBe(
      "https://app.shortcut.com/other/story/123",
    );
    expect(canonicalShortcutUrl("https://app.shortcut.com/acme/settings")).toBeNull();
  });
});

describe("fetchShortcutStory", () => {
  const story = { id: 123, name: "Rework retries", description: "Some details.", state: 3 };

  it("gives up after 5 seconds", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Settles only if the caller aborts it.
    const hang = ((_url: unknown, init?: RequestInit) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const settled = vi.fn();
    const pending = fetchShortcutStory(123, "k", hang).then((r) => (settled(), r));

    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalled();
    expect(await pending).toBeNull();
  });

  it("reads the story, resolving the state name, with the token header", async () => {
    const fake = fakeShortcut([story]);
    expect(await fetchShortcutStory(123, "test-key", fake.fetchImpl)).toEqual({
      id: 123,
      name: "Rework retries",
      description: "Some details.",
      state: "Done",
      updatedAt: "2026-08-10T00:00:00Z",
      appUrl: "https://app.shortcut.com/acme/story/123/some-title",
      subTasks: [],
    });
    expect(fake.calls.map((c) => c.path)).toEqual(["/stories/123", "/workflows"]);
    expect(fake.calls.every((c) => c.token === "test-key")).toBe(true);
  });

  it("reads sub-tasks only when the story has some", async () => {
    const fake = fakeShortcut([{ ...story, subTasks: [{ id: 124, name: "Slice", state: 1 }] }]);
    const got = await fetchShortcutStory(123, "k", fake.fetchImpl);
    expect(got!.subTasks).toMatchObject([{ id: 124, name: "Slice", state: "To Do" }]);
    expect(fake.calls.map((c) => c.path)).toContain("/stories/123/sub-tasks");
  });

  it("caches workflows for about ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = fakeShortcut([story]);
    const workflowCalls = () => fake.calls.filter((c) => c.path === "/workflows").length;
    await fetchShortcutStory(123, "k", fake.fetchImpl);
    await fetchShortcutStory(123, "k", fake.fetchImpl);
    expect(workflowCalls()).toBe(1);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await fetchShortcutStory(123, "k", fake.fetchImpl);
    expect(workflowCalls()).toBe(2);
  });

  it("refetches workflows once for an unknown state id, then says unknown", async () => {
    const fake = fakeShortcut([story, { id: 125, name: "New state", state: 99 }]);
    await fetchShortcutStory(123, "k", fake.fetchImpl);
    const got = await fetchShortcutStory(125, "k", fake.fetchImpl);
    expect(got!.state).toBe("unknown");
    expect(fake.calls.filter((c) => c.path === "/workflows")).toHaveLength(2);
  });

  it("returns null when the story, sub-task or workflow call fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const withSubs = { ...story, subTasks: [{ id: 124, name: "Slice" }] };
    for (const fail of [{ story: true }, { subTasks: true }, { workflows: true }]) {
      clearWorkflowCache();
      expect(await fetchShortcutStory(123, "k", fakeShortcut([withSubs], fail).fetchImpl)).toBeNull();
    }
    expect(await fetchShortcutStory(123, "k", dead)).toBeNull();
  });

  it("warns with status and story id, never the token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await fetchShortcutStory(123, "secret-token", fakeShortcut([story], { story: true }).fetchImpl);
    const leaky = (async () => {
      throw new Error("bad header secret-token");
    }) as unknown as typeof fetch;
    await fetchShortcutStory(123, "secret-token", leaky);

    const logged = warn.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("123");
    expect(logged).toContain("500");
    expect(logged).not.toContain("secret-token");
  });
});

describe("renderShortcutStory", () => {
  const sub = (id: number, over: Partial<ShortcutTask> = {}): ShortcutTask => ({
    id,
    name: `Slice ${id}`,
    state: "To Do",
    updatedAt: "2026-08-10T00:00:00Z",
    ...over,
  });
  const story = (over: Partial<ShortcutStory> = {}): ShortcutStory => ({
    id: 123,
    name: "Rework retries",
    description: "Parent description.",
    state: "In Progress",
    updatedAt: "2026-08-01T00:00:00Z",
    appUrl: null,
    subTasks: [],
    ...over,
  });
  const status = "Status: In Progress · updated 2026-08-01";

  it("leads with the status line, then the description", () => {
    expect(renderShortcutStory(story())).toBe(`${status}\nParent description.`);
    expect(renderShortcutStory(story({ description: null }))).toBe(`${status}\n(no description)`);
  });

  it("outlines sub-tasks with id, name, state and date", () => {
    const out = renderShortcutStory(story({ subTasks: [sub(124, { state: "Done" })] }));
    expect(out).toBe(`${status}\nParent description.\n└─ sc-124 — Slice 124 [Done] · updated 2026-08-10`);
  });

  it("caps the description", () => {
    expect(renderShortcutStory(story({ description: "y".repeat(3000) }))).toBe(`${status}\n${"y".repeat(2000)}`);
  });

  it("stops at the node cap and says how many were dropped", () => {
    const out = renderShortcutStory(story({ subTasks: Array.from({ length: 60 }, (_, i) => sub(i + 1)) }));
    expect(out.match(/└─ /g)).toHaveLength(SHORTCUT_MAX_NODES - 1);
    expect(out).toContain(`… ${60 - (SHORTCUT_MAX_NODES - 1)} further sub-tasks not shown`);
  });

  it("hard-caps the whole body and marks the truncation", () => {
    const subTasks = Array.from({ length: 40 }, (_, i) => sub(i + 1, { name: "z".repeat(500) }));
    const out = renderShortcutStory(story({ subTasks }));
    expect(out.length).toBeLessThanOrEqual(12_000 + "\n… truncated".length);
    expect(out.endsWith("\n… truncated")).toBe(true);
  });
});
