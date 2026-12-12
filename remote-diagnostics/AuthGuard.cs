using System;
using System.Diagnostics;
using System.Threading;

namespace SupraInventoryRemoteDiagnostics
{
    // A logical, data-free diagnostic is the only permitted target.
    // No process, HWND, browser, user-data directory or profile may be selected.
    // Unknown authentication state denies. Never construct evidence from a peer.
    public static class AuthGuard
    {
        public static bool AllowsTarget(bool verifiedLogicalTarget, string processName,
            int pid, IntPtr hwnd, string userDataDir, string profilePath,
            bool? authenticationOrSso, bool? crossOriginFrame, bool? passwordField)
        {
            return verifiedLogicalTarget && string.IsNullOrEmpty(processName) && pid == 0 &&
                hwnd == IntPtr.Zero && string.IsNullOrEmpty(userDataDir) &&
                string.IsNullOrEmpty(profilePath) && authenticationOrSso == false &&
                crossOriginFrame == false && passwordField == false;
        }

        public static LocalDiagnosticAuthorization AuthorizeLocal(Guid sessionId,
            bool explicitLocalConsent, bool freshLocalAuthVerified, bool verifiedLogicalTarget,
            string processName, int pid, IntPtr hwnd, string userDataDir, string profilePath,
            bool? authenticationOrSso, bool? crossOriginFrame, bool? passwordField)
        {
            if (sessionId == Guid.Empty || !explicitLocalConsent || !freshLocalAuthVerified ||
                !AllowsTarget(verifiedLogicalTarget, processName, pid, hwnd, userDataDir,
                    profilePath, authenticationOrSso, crossOriginFrame, passwordField)) return null;
            return new LocalDiagnosticAuthorization(sessionId);
        }
    }

    // Local proof is a single-use, short-lived capability. The caller must
    // actually verify local authorization before issuing it; not a peer proof.
    public sealed class LocalDiagnosticAuthorization
    {
        private readonly Guid sessionId;
        private readonly long expires;
        private int consumed;
        internal LocalDiagnosticAuthorization(Guid id)
        {
            sessionId = id;
            expires = Stopwatch.GetTimestamp() + 30L * Stopwatch.Frequency;
        }
        internal bool TryConsume(Guid id)
        {
            return id == sessionId && Stopwatch.GetTimestamp() < expires &&
                Interlocked.CompareExchange(ref consumed, 1, 0) == 0 &&
                Stopwatch.GetTimestamp() < expires;
        }
    }
}
