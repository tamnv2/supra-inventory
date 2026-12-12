using System;
using System.Threading;
using System.Threading.Tasks;
using SupraInventoryRemoteDiagnostics;
using SupraInventoryWebView2Host;

internal static class Program
{
    private static void Check(bool value, string name)
    {
        if (!value) throw new Exception(name);
        Console.WriteLine("PASS " + name);
    }
    private static bool Denied(Action action)
    {
        try { action(); return false; }
        catch (InvalidOperationException) { return true; }
    }

    private static void Main()
    {
        var id = DiagnosticTransportPolicy.TransportId;
        Check(!DiagnosticTransportPolicy.DefaultEnabled && !DiagnosticTransportPolicy.WmsAccess, "default-off immutable policy");
        Check(Denied(() => LocalDiagnosticExchange.Open(false, id, true, out _)), "disabled denies before token creation");
        Check(Denied(() => LocalDiagnosticExchange.Open(true, "unregistered", true, out _)), "unknown transport denied");
        Check(Denied(() => LocalDiagnosticExchange.Open(true, id, false, out _)), "missing local consent denied");
        Check(!DiagnosticTransportPolicy.AllowsNetworkEndpoint("127.0.0.1") &&
            !DiagnosticTransportPolicy.AllowsNetworkEndpoint("https://example.invalid"), "no network endpoint permitted");
        Check(!ImmutableWmsExclusionGuard.RemoteTargetAllowed &&
            Denied(() => ImmutableWmsExclusionGuard.RejectRemoteMode(new[] {"--remote=true"})) &&
            Denied(() => ImmutableWmsExclusionGuard.RejectRemoteMode(new[] {"--diagnostic"})), "managed host denies diagnostic startup");
        ImmutableWmsExclusionGuard.RejectRemoteMode(new[] {"--protected-default"});
        byte[] token;
        using (var exchange = LocalDiagnosticExchange.Open(true, id, true, out token))
        {
            Check(!exchange.IsActive && exchange.HasHandshakeTimer, "handshake pending");
            Check(Denied(() => exchange.SetOffer("v=0\r\n")), "offer before handshake denied");
            Check(!exchange.Accept(new byte[32]), "wrong token denied");
            int successes = 0;
            Parallel.For(0, 16, _ => { if (exchange.Accept(token)) Interlocked.Increment(ref successes); });
            Array.Clear(token, 0, token.Length);
            Check(successes == 1 && !exchange.HasHandshakeTimer, "single-use concurrent handshake and timer disposed");
            Check(exchange.IsActive && !exchange.Accept(token), "replay denied");
            exchange.SetOffer("v=0\r\ns=local offer\r\n");
            exchange.SetAnswer("v=0\r\ns=local answer\r\n");
            Check(exchange.GetOffer().Contains("local offer") && exchange.GetAnswer().Contains("local answer"), "in-process offer/answer exchange");
            exchange.Dispose();
            Check(!exchange.IsActive && !exchange.HasHandshakeTimer &&
                Denied(() => exchange.GetOffer()), "kill-switch closes adapter and drops descriptions");
        }
        using (var expiring = EphemeralSessionToken.Issue(TimeSpan.FromMilliseconds(100), out token))
        {
            // Observe the timer directly; do not call Pending (which also expires lazily).
            Check(SpinWait.SpinUntil(() => !expiring.HasExpiryTimer, 5000), "automatic TTL disposal");
            Check(!expiring.TryConsume(token), "expired token denied");
            Array.Clear(token, 0, token.Length);
        }
        Console.WriteLine("E542_LOCAL_CORE_PASS_NO_NETWORK_OR_CAPTURE");
    }
}
