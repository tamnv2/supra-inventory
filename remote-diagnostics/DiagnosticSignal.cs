using System;

namespace SupraInventoryRemoteDiagnostics
{
    public enum DiagnosticSignalKind { Offer, Answer }

    // No arbitrary strings, browser data, credentials, SDP, commands or media
    // cross this boundary. A message is only a typed random diagnostic ID.
    public static class DiagnosticSignal
    {
        private static string Prefix(DiagnosticSignalKind kind)
        {
            switch (kind)
            {
                case DiagnosticSignalKind.Offer: return "E542/1 offer ";
                case DiagnosticSignalKind.Answer: return "E542/1 answer ";
                default: throw new ArgumentOutOfRangeException(nameof(kind));
            }
        }
        public static string Encode(DiagnosticSignalKind kind, Guid sessionId)
        {
            if (sessionId == Guid.Empty) throw new ArgumentException("Missing diagnostic session.");
            return Prefix(kind) + sessionId.ToString("N");
        }
        public static Guid Decode(DiagnosticSignalKind kind, string message)
        {
            var prefix = Prefix(kind);
            Guid id;
            if (message == null || message.Length != prefix.Length + 32 ||
                !message.StartsWith(prefix, StringComparison.Ordinal) ||
                !Guid.TryParseExact(message.Substring(prefix.Length), "N", out id) || id == Guid.Empty)
                throw new InvalidOperationException("Invalid diagnostic signal.");
            return id;
        }
    }
}
