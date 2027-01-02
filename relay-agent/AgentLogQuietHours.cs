using System;

namespace SupraInventoryRelayAgent
{
    // Owner R3 rule (2027-01-02): between 00:00 VN (inclusive) and 05:00 VN
    // (exclusive) the Agent must never START a new log-upload request, regardless
    // of the machine time zone. Durable local sealing keeps running, ACKs for
    // requests already sent keep being applied, and nothing else (audit, log
    // view/download, business traffic, other cron) is affected.
    //
    // This is the single, reusable predicate behind the one gate in
    // AgentLogUploadBridge.UploadWorkerR2, so batch loops, manual sends, startup,
    // retry, flush, crash recovery, logout, unload, background and replay paths
    // all pass through the same decision.
    internal static class AgentLogQuietHours
    {
        internal static readonly TimeSpan BlockedFrom = TimeSpan.FromHours(0);
        internal static readonly TimeSpan BlockedUntil = TimeSpan.FromHours(5);

        // Vietnam wall clock. D167SkuSchedule owns the single VN time source
        // ("SE Asia Standard Time") so the Agent keeps one scheduling authority
        // and never reads the machine-local clock for VN decisions.
        internal static DateTime VnNow()
        {
            return D167SkuSchedule.VNNow();
        }

        // 00:00 inclusive, 05:00 exclusive.
        internal static bool IsBlocked(DateTime vn)
        {
            var t = vn.TimeOfDay;
            return t >= BlockedFrom && t < BlockedUntil;
        }

        // Earliest permitted instant for a blocked VN clock: VN 05:00 of that VN
        // day, expressed in UTC so it can be compared with DateTime.UtcNow.
        internal static DateTime NextOpenUtc(DateTime vn)
        {
            return D167SkuSchedule.VNLocalToUtc(vn.Date.Add(BlockedUntil));
        }

        // Gate for one individual request start. Returns false inside the quiet
        // window and reports the earliest permitted retry instant, so the caller
        // re-arms once at VN 05:00 instead of retrying inside the window.
        internal static bool ShouldStartRequest(DateTime vn, out DateTime nextOpenUtc)
        {
            nextOpenUtc = DateTime.MinValue;
            if (!IsBlocked(vn)) return true;
            nextOpenUtc = NextOpenUtc(vn);
            return false;
        }

        // Offline code-only self-test. No provider request, credential, WMS session
        // or main Agent UI is touched.
        internal static bool SelfTest()
        {
            var day = new DateTime(2027, 1, 2);
            var before = day.AddSeconds(-1);                    // 2027-01-01 23:59:59 VN
            var midnight = day;                                 // 00:00:00 VN
            var lastBlocked = day.AddHours(5).AddSeconds(-1);   // 04:59:59 VN
            var open = day.AddHours(5);                         // 05:00:00 VN

            if (IsBlocked(before)) return false;
            if (!IsBlocked(midnight)) return false;
            if (!IsBlocked(lastBlocked)) return false;
            if (IsBlocked(open)) return false;
            if (IsBlocked(open.AddSeconds(1))) return false;
            // Today 23:59:59 belongs to today, never to tomorrow quiet window.
            if (IsBlocked(day.AddDays(1).AddSeconds(-1))) return false;
            // 00:00 and 04:59:59 share the same next permitted instant: VN 05:00.
            DateTime next;
            if (!ShouldStartRequest(before, out next)) return false;
            if (next != DateTime.MinValue) return false;
            if (ShouldStartRequest(midnight, out next)) return false;
            if (next != new DateTime(2027, 1, 1, 22, 0, 0, DateTimeKind.Utc)) return false;
            if (ShouldStartRequest(lastBlocked, out next)) return false;
            if (next != new DateTime(2027, 1, 1, 22, 0, 0, DateTimeKind.Utc)) return false;
            if (!ShouldStartRequest(open, out next)) return false;
            if (next != DateTime.MinValue) return false;

            // Machine time zone independence: the VN wall clock is derived from a
            // UTC instant plus the VN zone id, never from the local clock.
            var vnZone = TimeZoneInfo.FindSystemTimeZoneById("SE Asia Standard Time");
            var vnFromUtc = VnNow();
            if (vnFromUtc.Kind == DateTimeKind.Local) return false;
            if (TimeZoneInfo.ConvertTimeFromUtc(
                    new DateTime(2027, 1, 1, 17, 0, 0, DateTimeKind.Utc),
                    vnZone) != midnight)
                return false;
            // The VN clock must track UTC + VN offset, never the machine clock: on a
            // non-Vietnam machine a local-clock implementation fails this check.
            var utcNow = DateTime.UtcNow;
            var vnOffsetNow = vnZone.GetUtcOffset(utcNow);
            if (Math.Abs((VnNow() - utcNow - vnOffsetNow).TotalSeconds) > 5) return false;

            // Mid-batch: a flush already sending stops starting NEW requests at the
            // first 00:00 instant and keeps the remaining bundles spooled.
            var clocks = new[] { day.AddSeconds(-2), before, midnight, day.AddSeconds(30) };
            var started = 0;
            foreach (var clock in clocks)
            {
                if (!ShouldStartRequest(clock, out next)) break;
                started++;
            }
            if (started != 2) return false;

            // A request that passed the gate at 23:59:59 finishes and its ACK is
            // applied: the gate is a start-only decision, taken exactly once.
            if (!ShouldStartRequest(before, out next)) return false;

            // GD2: deferred quiet-hours traffic must merge into the staggered
            // 06:00 VN slot (never burst simultaneously at 05:00:00 VN).
            var morningA = AgentLogUploadBridge.NextStaggeredMorningSlotUtc(midnight, "agent-a");
            var morningB = AgentLogUploadBridge.NextStaggeredMorningSlotUtc(midnight, "agent-b");
            var vn0600Utc = D167SkuSchedule.VNLocalToUtc(day.AddHours(6));
            var vn0610Utc = D167SkuSchedule.VNLocalToUtc(day.AddHours(6).AddMinutes(10));
            if (morningA < vn0600Utc || morningA > vn0610Utc) return false;
            if (morningB < vn0600Utc || morningB > vn0610Utc) return false;
            if (morningA == morningB) return false;
            return true;
        }
    }
}
