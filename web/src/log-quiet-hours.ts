/**
 * Owner quiet window for client log upload (SUPRA 02 R3, 2027-01-02).
 *
 * Between 00:00 and before 05:00 Asia/Ho_Chi_Minh no NEW log-upload request may
 * be started from any client source - not mid-batch, not a manual send, not a
 * retry, flush, startup, crash recovery, logout, unload, background or replay.
 * Local durable recording still happens and an ACK for a request that already
 * left is still applied. After 05:00 the withheld work merges into the next
 * normal turn only: nothing is flushed at once and no missed schedule is
 * replayed one by one.
 *
 * The verdict is a pure function of an instant so it is testable and identical on
 * every device regardless of its own time zone.
 */

export const LOG_QUIET_START_HOUR = 0;
export const LOG_QUIET_END_HOUR = 5;
export const LOG_QUIET_TIME_ZONE = "Asia/Ho_Chi_Minh";

/** Vietnam wall-clock hour (0-23) of an instant, independent of the host zone. */
export function vietnamHour(instant: Date | number): number {
  const date = typeof instant === "number" ? new Date(instant) : instant;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: LOG_QUIET_TIME_ZONE,
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  return Number.isFinite(hour) ? hour : 0;
}

/** True from 00:00 inclusive until 05:00 exclusive, Vietnam time. */
export function isLogQuietHour(instant: Date | number): boolean {
  const hour = vietnamHour(instant);
  return hour >= LOG_QUIET_START_HOUR && hour < LOG_QUIET_END_HOUR;
}

/** The first instant at or after `instant` when a new request may start again. */
export function nextLogWindowOpensAt(instant: Date | number): Date {
  const date = typeof instant === "number" ? new Date(instant) : instant;
  if (!isLogQuietHour(date)) return date;
  // Vietnam is a fixed UTC+7 offset with no DST, so 05:00 VN is 22:00 UTC on the
  // previous calendar date and no zone table is needed.
  const vietnam = new Date(date.getTime() + 7 * 3_600_000);
  const openMs = Date.UTC(
    vietnam.getUTCFullYear(),
    vietnam.getUTCMonth(),
    vietnam.getUTCDate(),
    LOG_QUIET_END_HOUR,
  ) - 7 * 3_600_000;
  return new Date(openMs);
}
