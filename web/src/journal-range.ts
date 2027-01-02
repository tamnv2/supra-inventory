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
