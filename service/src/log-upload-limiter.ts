/**
 * Per-device upload limiter shared by the Windows/Android client log routes.
 *
 * The window exists to suppress a device re-sending the same bundle in a tight
 * loop. It must never punish a legitimate retry: an attempt holds only an
 * in-flight reservation while it runs, and only a *completed* upload arms the
 * window. Reserving the window before the upload finished (the previous
 * behaviour) made every failed or slow upload answer the following honest retry
 * with 429, which produced retry storms instead of preventing them.
 */

export interface UploadLimiterTicket {
  key: string;
}

export interface UploadLimiterDecision {
  allowed: boolean;
  retryAfterSeconds: number;
  ticket?: UploadLimiterTicket;
}

export interface UploadLimiter {
  begin(key: string, now: number): UploadLimiterDecision;
  complete(ticket: UploadLimiterTicket, now: number): void;
  abort(ticket: UploadLimiterTicket): void;
  size(): number;
}

export const WORKER_DEVICE_LIMITER = "WORKER_DEVICE_LIMITER";

export function createUploadLimiter(windowMs: number, maxEntries = 512, retainMs = 12 * 60 * 60_000): UploadLimiter {
  const lastCompletedAt = new Map<string, number>();
  const inFlight = new Set<string>();

  function prune(now: number): void {
    const cutoff = now - retainMs;
    for (const [key, completedAt] of lastCompletedAt) {
      if (completedAt < cutoff) lastCompletedAt.delete(key);
    }
  }

  return {
    begin(key, now) {
      const completedAt = lastCompletedAt.get(key) || 0;
      const elapsed = now - completedAt;
      if (completedAt > 0 && elapsed >= 0 && elapsed < windowMs) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((windowMs - elapsed) / 1000)) };
      }
      if (inFlight.has(key)) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)) };
      }
      inFlight.add(key);
      return { allowed: true, retryAfterSeconds: 0, ticket: { key } };
    },
    complete(ticket, now) {
      if (!inFlight.delete(ticket.key)) return;
      lastCompletedAt.set(ticket.key, now);
      if (lastCompletedAt.size > maxEntries) prune(now);
    },
    abort(ticket) {
      inFlight.delete(ticket.key);
    },
    size() {
      return lastCompletedAt.size;
    },
  };
}
