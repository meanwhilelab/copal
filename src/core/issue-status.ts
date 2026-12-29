// The status line that opens every fetched issue body, written by both renderers
// (core/linear.ts, core/shortcut.ts) and read back for the chip and the rebuild.

export const statusLine = (state: string, updatedAt: string | null) =>
  `Status: ${state}${updatedAt ? ` · updated ${updatedAt.slice(0, 10)}` : ""}`;

/** The status in a body's first line; null when the issue was never fetched. */
export function parseStatus(body: string | null): string | null {
  return body?.split("\n", 1)[0]!.match(/^Status: (.+?)(?: · updated \d{4}-\d{2}-\d{2})?$/)?.[1] ?? null;
}
