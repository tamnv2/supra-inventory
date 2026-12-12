using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

namespace SupraInventoryRemoteDiagnostics
{
    public interface ISignalingTransport : IDisposable
    {
        bool IsActive { get; }
        Task PublishAsync(DiagnosticSignalKind kind, Guid sessionId, CancellationToken cancellationToken);
        Task<Guid> ReadAsync(DiagnosticSignalKind kind, CancellationToken cancellationToken);
        void Close();
        void KillSwitch();
    }

    // Local signaling building block only. No peer connection, capture, IPC or socket.
    // The caller must supply a trusted local consent decision. Not a UI consent verifier.
    public sealed class LocalDiagnosticExchange : ISignalingTransport
    {
        private readonly object gate = new object();
        private EphemeralSessionToken handshake;
        private string offer;
        private string answer;
        private bool accepted;
        private bool closed;
        private const int MaxDescriptionLength = 65536;
        private static readonly TimeSpan MaximumIdle = TimeSpan.FromMinutes(2);
        private readonly TimeSpan idleTimeout;
        private long idleDeadline;
        private Timer idleTimer;

        private LocalDiagnosticExchange(EphemeralSessionToken token, TimeSpan idleTimeout)
        {
            handshake = token;
            this.idleTimeout = idleTimeout;
        }

        public static LocalDiagnosticExchange Open(bool enabled, string transportId,
            bool localConsent, out byte[] proof)
        {
            return Open(enabled, transportId, localConsent, MaximumIdle, out proof);
        }

        public static LocalDiagnosticExchange Open(bool enabled, string transportId,
            bool explicitLocalConsent, TimeSpan idleTimeout, out byte[] proof)
        {
            proof = null;
            if (!explicitLocalConsent || !DiagnosticTransportPolicy.CanOpen(enabled, transportId))
                throw new InvalidOperationException("Diagnostic transport denied.");
            if (idleTimeout <= TimeSpan.Zero || idleTimeout > MaximumIdle)
                throw new ArgumentOutOfRangeException(nameof(idleTimeout));
            var token = EphemeralSessionToken.Issue(TimeSpan.FromSeconds(30), out proof);
            return new LocalDiagnosticExchange(token, idleTimeout);
        }

        public bool Accept(byte[] proof)
        {
            lock (gate)
            {
                if (closed || accepted || handshake == null) return false;
                if (!handshake.TryConsume(proof)) return false;
                handshake.Dispose();
                handshake = null;
                accepted = true;
                try
                {
                    idleTimer = new Timer(OnIdle, null, Timeout.Infinite, Timeout.Infinite);
                    TouchLocked();
                    return true;
                }
                catch { CloseLocked(); throw; }
            }
        }

        public void SetOffer(string value)
        {
            lock (gate)
            {
                RequireActive();
                if (offer != null) throw new InvalidOperationException("Offer already set.");
                ValidateDescription(value);
                offer = value;
                TouchLocked();
            }
        }

        public string GetOffer() { lock (gate) { RequireActive(); return offer; } }

        public void SetAnswer(string value)
        {
            lock (gate)
            {
                RequireActive();
                if (offer == null || answer != null) throw new InvalidOperationException("Unexpected answer.");
                ValidateDescription(value);
                answer = value;
                TouchLocked();
            }
        }

        public string GetAnswer() { lock (gate) { RequireActive(); return answer; } }

        // In-process negotiation accepts descriptions without network candidates only.
        // A real ICE transport must have separate approval and implementation.
        private static void ValidateDescription(string value)
        {
            if (string.IsNullOrEmpty(value) || value.Length > MaxDescriptionLength ||
                !value.StartsWith("v=0\r\n", StringComparison.Ordinal) ||
                value.IndexOf('\0') >= 0 ||
                value.IndexOf("a=candidate:", StringComparison.OrdinalIgnoreCase) >= 0)
                throw new ArgumentException("Invalid local description.");
        }

        // Fixed, data-free signaling shared with the WSS contract.
        public Task PublishAsync(DiagnosticSignalKind kind, Guid sessionId, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var description = "v=0\r\ns=" + DiagnosticSignal.Encode(kind, sessionId) + "\r\n";
            if (kind == DiagnosticSignalKind.Offer) SetOffer(description);
            else SetAnswer(description);
            return Task.CompletedTask;
        }

        public Task<Guid> ReadAsync(DiagnosticSignalKind kind, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var description = kind == DiagnosticSignalKind.Offer ? GetOffer() : GetAnswer();
            const string prefix = "v=0\r\ns=";
            if (description == null || !description.StartsWith(prefix, StringComparison.Ordinal) ||
                !description.EndsWith("\r\n", StringComparison.Ordinal))
                throw new InvalidOperationException("Diagnostic signal unavailable.");
            return Task.FromResult(DiagnosticSignal.Decode(kind,
                description.Substring(prefix.Length, description.Length - prefix.Length - 2)));
        }

        private void RequireActive()
        {
            ExpireLocked();
            if (closed || !accepted) throw new InvalidOperationException("Diagnostic handshake required.");
        }

        private void TouchLocked()
        {
            idleDeadline = Stopwatch.GetTimestamp() +
                (long)Math.Ceiling(idleTimeout.TotalSeconds * Stopwatch.Frequency);
            idleTimer.Change(idleTimeout, Timeout.InfiniteTimeSpan);
        }

        private void ExpireLocked()
        {
            if (accepted && Stopwatch.GetTimestamp() >= idleDeadline) CloseLocked();
        }

        private void OnIdle(object ignored)
        {
            lock (gate)
            {
                if (closed || !accepted || idleTimer == null) return;
                ExpireLocked();
                // A previously queued callback must not revoke a freshly extended deadline.
                if (!closed)
                {
                    var remaining = Math.Max(1.0, (idleDeadline - Stopwatch.GetTimestamp()) * 1000.0 / Stopwatch.Frequency);
                    idleTimer.Change(TimeSpan.FromMilliseconds(Math.Ceiling(remaining)), Timeout.InfiniteTimeSpan);
                }
            }
        }

        public bool IsActive { get { lock (gate) { ExpireLocked(); return accepted && !closed; } } }
        public bool HasHandshakeTimer { get { lock (gate) return handshake != null && handshake.HasExpiryTimer; } }
        public bool HasIdleTimer { get { lock (gate) return idleTimer != null; } }

        // Explicit local revocation/kill-switch at the adapter boundary.
        public void Close() { lock (gate) CloseLocked(); }
        public void KillSwitch() { Close(); }
        public void Dispose() { Close(); }

        private void CloseLocked()
        {
            closed = true;
            accepted = false;
            offer = null;
            answer = null;
            if (handshake != null) { handshake.Dispose(); handshake = null; }
            var timer = idleTimer;
            idleTimer = null;
            if (timer != null) timer.Dispose();
        }
    }
}
