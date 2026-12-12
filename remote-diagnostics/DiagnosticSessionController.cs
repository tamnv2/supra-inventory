using System;

namespace SupraInventoryRemoteDiagnostics
{
    // Shared lifetime boundary for Agent196 and Lite. Default-off creates no
    // background work, socket, capture, token or timer. Only the in-process
    // diagnostic transport is registered for use; no production remote start.
    public sealed class DiagnosticSessionController : IDisposable
    {
        private readonly object gate = new object();
        private readonly bool enabled;
        private LocalDiagnosticExchange exchange;
        private bool disposed;

        public DiagnosticSessionController(bool enabled = DiagnosticTransportPolicy.DefaultEnabled)
        {
            this.enabled = enabled;
        }

        public bool TryOpen(Guid sessionId, LocalDiagnosticAuthorization authorization, out byte[] proof)
        {
            lock (gate)
            {
                proof = null;
                ReapLocked();
                if (disposed || !enabled || exchange != null ||
                    authorization == null || !authorization.TryConsume(sessionId)) return false;
                exchange = LocalDiagnosticExchange.Open(true, DiagnosticTransportPolicy.TransportId,
                    sessionId, true, out proof);
                return true;
            }
        }

        public bool Accept(byte[] proof)
        {
            lock (gate)
            {
                ReapLocked();
                return !disposed && exchange != null && exchange.Accept(proof);
            }
        }

        private void ReapLocked()
        {
            if (exchange != null && !exchange.IsActive && !exchange.HasHandshakeTimer)
            {
                exchange.Close();
                exchange = null;
            }
        }

        public int ActiveSessions
        {
            get { lock (gate) { ReapLocked(); return exchange != null && exchange.IsActive ? 1 : 0; } }
        }
        public int OpenTimers
        {
            get { lock (gate) { ReapLocked(); return exchange == null ? 0 :
                (exchange.HasHandshakeTimer ? 1 : 0) + (exchange.HasIdleTimer ? 1 : 0); } }
        }
        public string Status
        {
            get { lock (gate) { ReapLocked(); return exchange == null ? "Tắt" :
                exchange.IsActive ? "Cục bộ" : "Chờ xác nhận"; } }
        }
        public void Close()
        {
            lock (gate)
            {
                if (exchange != null) { exchange.Close(); exchange = null; }
            }
        }
        // Close is reusable; kill-switch requires a new controller and
        // fresh local authorization, never a delayed completion of old work.
        public void KillSwitch() { Dispose(); }
        public void Dispose()
        {
            lock (gate)
            {
                disposed = true;
                if (exchange != null) { exchange.Close(); exchange = null; }
            }
        }

        public static bool SelfTest()
        {
            var id = Guid.NewGuid();
            byte[] proof = null;
            try
            {
                var auth = AuthGuard.AuthorizeLocal(id, true, true, true,
                    null, 0, IntPtr.Zero, null, null, false, false, false);
                using (var disabled = new DiagnosticSessionController())
                    if (disabled.ActiveSessions != 0 || disabled.OpenTimers != 0 ||
                        disabled.TryOpen(id, auth, out proof) || proof != null) return false;
                using (var enabled = new DiagnosticSessionController(true))
                {
                    if (!enabled.TryOpen(id, auth, out proof) || enabled.OpenTimers != 1 ||
                        !enabled.Accept(proof) || enabled.ActiveSessions != 1 || enabled.OpenTimers != 1)
                        return false;
                    enabled.Close();
                    if (enabled.ActiveSessions != 0 || enabled.OpenTimers != 0 || enabled.Accept(proof) ||
                        enabled.TryOpen(id, auth, out var replay)) return false;
                    Array.Clear(proof, 0, proof.Length);
                    auth = AuthGuard.AuthorizeLocal(id, true, true, true,
                        null, 0, IntPtr.Zero, null, null, false, false, false);
                    if (!enabled.TryOpen(id, auth, out proof)) return false;
                    enabled.KillSwitch();
                    var fresh = AuthGuard.AuthorizeLocal(id, true, true, true,
                        null, 0, IntPtr.Zero, null, null, false, false, false);
                    return enabled.ActiveSessions == 0 && enabled.OpenTimers == 0 &&
                        !enabled.Accept(proof) && !enabled.TryOpen(id, fresh, out var denied);
                }
            }
            finally { if (proof != null) Array.Clear(proof, 0, proof.Length); }
        }
    }
}
