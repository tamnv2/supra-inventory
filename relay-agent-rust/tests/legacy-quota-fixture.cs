// Compiles with the exact unmodified v195 FirestoreQuotaGuard.cs.
// Synthetic counters only; no session, network or provider.
using System;
using System.Collections.Generic;
namespace SupraInventoryRelayAgent
{
    internal static class LegacyQuotaFixture
    {
        private static int Main()
        {
            var bands = new List<string>();
            Action<string> log = delegate(string text)
            {
                foreach (string part in text.Split(' '))
                    if (part.StartsWith("level=", StringComparison.Ordinal))
                        bands.Add(part.Substring(6));
            };
            FirestoreQuotaGuard.Record("GET", "", "ROLE_READ", log);
            FirestoreQuotaGuard.Record("POST", ":runQuery", "ROLE_READ", log);
            FirestoreQuotaGuard.RecordReadDocuments(4, "ROLE_READ", log);
            FirestoreQuotaGuard.Record("PATCH", "", "ROLE_WRITE", log);
            FirestoreQuotaGuard.Record("DELETE", "", "ROLE_WRITE", log);
            FirestoreQuotaGuard.RecordOutcome("ROLE_READ", "GET", true, 15, "");
            FirestoreQuotaGuard.RecordOutcome("ROLE_READ", "GET", false, 200000, "NETWORK");
            FirestoreQuotaGuard.RecordHaDiagnostic("NEXT_A_LIVENESS", "COMMON_FIRESTORE");
            FirestoreQuotaGuard.RecordListenerEvent("PENDING", "OPEN");
            FirestoreQuotaGuard.RecordReadDocuments(31496, "ROLE_READ", log);
            FirestoreQuotaGuard.RecordReadDocuments(6751, "ROLE_READ", log);
            if (!FirestoreQuotaGuard.AllowOptionalFastPath()) return 2;
            FirestoreQuotaGuard.RecordReadDocuments(4501, "ROLE_READ", log);
            if (FirestoreQuotaGuard.AllowOptionalFastPath()) return 3;
            for (int i=0; i<2000; i++)
                if (!FirestoreQuotaGuard.TryReserveD158ResilienceRead()) return 4;
            if (FirestoreQuotaGuard.TryReserveD158ResilienceRead()) return 5;
            Console.WriteLine(string.Join(",", bands.ToArray()));
            Console.WriteLine(FirestoreQuotaGuard.SnapshotUsageAudit());
            return 0;
        }
    }
}
