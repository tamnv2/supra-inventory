// Journal day/window math, shared by the Web journal UI and its unit tests.
// One R2 query is capped at 31 days server-side, so a longer range has to be
// fetched as consecutive windows.
export const JOURNAL_MAX_WINDOW_MS = 31 * 86_400_000;

// A log day is the Asia/Ho_Chi_Minh calendar day: 00:00 inclusive to 00:00 the
// next day exclusive. This is a log-day, never the 05:00 shift boundary.
export function journalDayRange(day: string): { from: string; to: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("INVALID_JOURNAL_DAY");
  const start = new Date(`${day}T00:00:00+07:00`);
  if (Number.isNaN(start.getTime())) throw new Error("INVALID_JOURNAL_DAY");
  return { from: start.toISOString(), to: new Date(start.getTime() + 86_400_000).toISOString() };
}

// Windows join to exactly [from, to): no gap, no overlap, last one clipped.
export function journalWindows(from: string, to: string): Array<{ from: string; to: string }> {
  const windows: Array<{ from: string; to: string }> = [];
  const end = Date.parse(to);
  let cursor = Date.parse(from);
  if (!Number.isFinite(cursor) || !Number.isFinite(end) || end <= cursor) return windows;
  while (cursor < end) {
    const stop = Math.min(cursor + JOURNAL_MAX_WINDOW_MS, end);
    windows.push({ from: new Date(cursor).toISOString(), to: new Date(stop).toISOString() });
    cursor = stop;
  }
  return windows;
}

// A page is one server cursor inside one window. Pages walk the selected range
// newest window first so the list reaches records on both sides of an empty
// window instead of stopping at the newest 31 days.
export type JournalPage = { window: number; cursor: string };

export function journalPageWindows(from: string, to: string): Array<{ from: string; to: string }> {
  return journalWindows(from, to).reverse();
}

export function journalNextPage(page: JournalPage, windowCount: number, nextCursor: string): JournalPage | null {
  if (nextCursor) return { window: page.window, cursor: nextCursor };
  return page.window + 1 < windowCount ? { window: page.window + 1, cursor: "" } : null;
}

// One export call is capped server-side (2.000 records / 10 MB), so a window that
// cannot fit inside the cap is halved until it does. A window already too small
// to halve is handed back unchanged so the caller reports the shortfall honestly
// instead of pretending the export is complete.
export const JOURNAL_MIN_SPLIT_MS = 60 * 60_000;

export function journalHalveWindow(
  window: { from: string; to: string },
  minSpanMs = JOURNAL_MIN_SPLIT_MS,
): [{ from: string; to: string }, { from: string; to: string }] | null {
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to - from <= minSpanMs) return null;
  const mid = new Date(from + Math.floor((to - from) / 2)).toISOString();
  return [{ from: window.from, to: mid }, { from: mid, to: window.to }];
}


export type JournalPageResult<T> = { records: T[]; cursor: string | null };

// Loads one page for the UI. It walks forward past windows that hold nothing so
// an empty window can never hide the records before it, and it rewrites the page
// pointer in place so "previous/next" still step through the real positions.
export async function journalLoadPage<T>(
  pages: JournalPage[],
  index: number,
  windows: Array<{ from: string; to: string }>,
  load: (range: { from: string; to: string }, cursor: string) => Promise<JournalPageResult<T>>,
): Promise<{ page: JournalPage | null; records: T[]; next: JournalPage | null }> {
  let page: JournalPage | null = pages[index] || { window: 0, cursor: "" };
  for (let guard = 0; guard <= windows.length; guard += 1) {
    if (!page || page.window >= windows.length) return { page: null, records: [], next: null };
    const result = await load(windows[page.window], page.cursor);
    const next = journalNextPage(page, windows.length, result.cursor || "");
    if (result.records.length || !next || next.window === page.window) return { page, records: result.records, next };
    page = next;
    pages[index] = next;
  }
  return { page: null, records: [], next: null };
}

