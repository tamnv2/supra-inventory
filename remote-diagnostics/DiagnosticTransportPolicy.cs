using System;

namespace SupraInventoryRemoteDiagnostics
{
    // Exact code-only registry entry is checked by the PR guard.
    // There is deliberately no network endpoint, socket factory, or configurable override.
    public static class DiagnosticTransportPolicy
    {
        public const string TransportId = "d173-e542-local-diagnostic-inproc-v1";
        public const string Scope = "non_wms_diagnostic_only";
        public const bool WmsAccess = false;
        public const bool DefaultEnabled = false;

        public static bool CanOpen(bool enabled, string transportId)
        {
            return enabled && string.Equals(transportId, TransportId, StringComparison.Ordinal);
        }

        // This registered in-process adapter has no permitted network/ICE address.
        public static bool AllowsNetworkEndpoint(string endpoint) { return false; }
    }
}
