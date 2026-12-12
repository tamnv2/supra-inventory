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

    // Fixed session-bound signals only; no strings, capture, IPC or socket.
    public sealed class LocalDiagnosticExchange : ISignalingTransport
    {
        private readonly object gate = new object();
        private readonly Guid sessionId;
        private EphemeralSessionToken handshake;
        private bool offer, answer, offerRead, answerRead, accepted, closed;
        private static readonly TimeSpan MaximumIdle = TimeSpan.FromMinutes(2);
        private readonly TimeSpan idleTimeout;
        private long idleDeadline, absoluteDeadline;
        private Timer idleTimer;

        private LocalDiagnosticExchange(Guid id, EphemeralSessionToken token, TimeSpan idleTimeout)
        { sessionId = id; handshake = token; this.idleTimeout = idleTimeout; }

        public static LocalDiagnosticExchange Open(bool enabled, string transportId,
            Guid sessionId, bool localConsent, out byte[] proof)
        { return Open(enabled, transportId, sessionId, localConsent, MaximumIdle, out proof); }

        public static LocalDiagnosticExchange Open(bool enabled, string transportId,
            Guid sessionId, bool explicitLocalConsent, TimeSpan idleTimeout, out byte[] proof)
        {
            proof = null;
            if (sessionId == Guid.Empty || !explicitLocalConsent ||
                !DiagnosticTransportPolicy.CanOpen(enabled, transportId))
                throw new InvalidOperationException("Diagnostic transport denied.");
            if (idleTimeout <= TimeSpan.Zero || idleTimeout > MaximumIdle)
                throw new ArgumentOutOfRangeException(nameof(idleTimeout));
            var token = EphemeralSessionToken.Issue(TimeSpan.FromSeconds(30), out proof);
            return new LocalDiagnosticExchange(sessionId, token, idleTimeout);
        }

        public bool Accept(byte[] proof)
        {
            lock (gate)
            {
                if (closed || accepted || handshake == null || !handshake.TryConsume(proof)) return false;
                handshake.Dispose(); handshake = null; accepted = true;
                absoluteDeadline = Stopwatch.GetTimestamp() + 120L * Stopwatch.Frequency;
                try
                {
                    idleTimer = new Timer(OnIdle, null, Timeout.Infinite, Timeout.Infinite);
                    TouchLocked(); return true;
                }
                catch { CloseLocked(); throw; }
            }
        }

        public Task PublishAsync(DiagnosticSignalKind kind, Guid id, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            lock (gate)
            {
                RequireActive();
                if (id != sessionId) { CloseLocked(); throw new InvalidOperationException("Diagnostic session mismatch."); }
                if (kind == DiagnosticSignalKind.Offer && !offer) offer = true;
                else if (kind == DiagnosticSignalKind.Answer && offer && !answer) answer = true;
                else { CloseLocked(); throw new InvalidOperationException("Unexpected or replayed diagnostic signal."); }
                TouchLocked();
            }
            return Task.CompletedTask;
        }

        public Task<Guid> ReadAsync(DiagnosticSignalKind kind, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            lock (gate)
            {
                RequireActive();
                if (kind == DiagnosticSignalKind.Offer && offer && !offerRead) offerRead = true;
                else if (kind == DiagnosticSignalKind.Answer && answer && offerRead && !answerRead) answerRead = true;
                else { CloseLocked(); throw new InvalidOperationException("Unexpected or replayed diagnostic read."); }
                return Task.FromResult(sessionId);
            }
        }

        private void RequireActive()
        {
            ExpireLocked();
            if (closed || !accepted) throw new InvalidOperationException("Diagnostic handshake required.");
        }
        private void TouchLocked()
        {
            idleDeadline = Math.Min(absoluteDeadline, Stopwatch.GetTimestamp() +
                (long)Math.Ceiling(idleTimeout.TotalSeconds * Stopwatch.Frequency));
            ScheduleLocked();
        }
        private void ScheduleLocked()
        {
            var remaining = Math.Max(1.0, (idleDeadline - Stopwatch.GetTimestamp()) * 1000.0 / Stopwatch.Frequency);
            idleTimer.Change(TimeSpan.FromMilliseconds(Math.Ceiling(remaining)), Timeout.InfiniteTimeSpan);
        }
        private void ExpireLocked()
        { if (accepted && Stopwatch.GetTimestamp() >= idleDeadline) CloseLocked(); }
        private void OnIdle(object ignored)
        {
            lock (gate)
            {
                if (closed || !accepted || idleTimer == null) return;
                ExpireLocked(); if (!closed) ScheduleLocked();
            }
        }
        public bool IsActive { get { lock (gate) { ExpireLocked(); return accepted && !closed; } } }
        public bool HasHandshakeTimer { get { lock (gate) return handshake != null && handshake.HasExpiryTimer; } }
        public bool HasIdleTimer { get { lock (gate) return idleTimer != null; } }
        public void Close() { lock (gate) CloseLocked(); }
        public void KillSwitch() { Close(); }
        public void Dispose() { Close(); }
        private void CloseLocked()
        {
            closed = true; accepted = false; offer = answer = offerRead = answerRead = false;
            if (handshake != null) { handshake.Dispose(); handshake = null; }
            var timer = idleTimer; idleTimer = null; if (timer != null) timer.Dispose();
        }
    }
}
