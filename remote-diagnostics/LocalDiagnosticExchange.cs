using System;

namespace SupraInventoryRemoteDiagnostics
{
    // Local signaling building block only. No peer connection, capture, IPC or socket.
    // The caller must supply a trusted local consent decision. Not a UI consent verifier.
    public sealed class LocalDiagnosticExchange : IDisposable
    {
        private readonly object gate = new object();
        private EphemeralSessionToken handshake;
        private string offer;
        private string answer;
        private bool accepted;
        private bool closed;
        private const int MaxDescriptionLength = 65536;

        private LocalDiagnosticExchange(EphemeralSessionToken token) { handshake = token; }

        public static LocalDiagnosticExchange Open(bool enabled, string transportId,
            bool localConsent, out byte[] proof)
        {
            proof = null;
            if (!localConsent || !DiagnosticTransportPolicy.CanOpen(enabled, transportId))
                throw new InvalidOperationException("Diagnostic transport denied.");
            var token = EphemeralSessionToken.Issue(TimeSpan.FromSeconds(30), out proof);
            return new LocalDiagnosticExchange(token);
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
                return true;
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

        private void RequireActive()
        {
            if (closed || !accepted) throw new InvalidOperationException("Diagnostic handshake required.");
        }

        public bool IsActive { get { lock (gate) return accepted && !closed; } }
        public bool HasHandshakeTimer { get { lock (gate) return handshake != null && handshake.HasExpiryTimer; } }

        // Explicit local revocation/kill-switch at the adapter boundary.
        public void Dispose()
        {
            lock (gate)
            {
                closed = true;
                accepted = false;
                offer = null;
                answer = null;
                if (handshake != null) { handshake.Dispose(); handshake = null; }
            }
        }
    }
}
