using System;

namespace SupraInventoryWebView2Host
{
    // This executable owns the protected operational browser, including its child
    // windows and shared profile. It never serves as a diagnostic target.
    // No runtime flag or configuration can grant a diagnostic mode here.
    internal static class ImmutableWmsExclusionGuard
    {
        internal const bool RemoteTargetAllowed = false;

        internal static void RejectRemoteMode(string[] args)
        {
            foreach (var arg in args ?? new string[0])
            {
                if (arg == null) continue;
                if (arg.StartsWith("--remote", StringComparison.OrdinalIgnoreCase) ||
                    arg.StartsWith("--diagnostic", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Managed host diagnostic mode denied.");
            }
        }
    }
}
