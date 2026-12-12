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
        var session = Guid.NewGuid();
        Check(!DiagnosticTransportPolicy.DefaultEnabled && !DiagnosticTransportPolicy.WmsAccess, "default-off immutable policy");
        Check(Denied(() => LocalDiagnosticExchange.Open(false, id, session, true, out _)), "disabled denies before token creation");
        Check(Denied(() => LocalDiagnosticExchange.Open(true, "unregistered", session, true, out _)), "unknown transport denied");
        Check(Denied(() => LocalDiagnosticExchange.Open(true, id, session, false, out _)), "missing local consent denied");
        Check(!DiagnosticTransportPolicy.AllowsNetworkEndpoint("127.0.0.1") &&
            !DiagnosticTransportPolicy.AllowsNetworkEndpoint("https://example.invalid"), "no network endpoint permitted");
        Check(!ImmutableWmsExclusionGuard.RemoteTargetAllowed &&
            Denied(() => ImmutableWmsExclusionGuard.RejectRemoteMode(new[] {"--remote=true"})) &&
            Denied(() => ImmutableWmsExclusionGuard.RejectRemoteMode(new[] {"--diagnostic"})), "managed host denies diagnostic startup");
        ImmutableWmsExclusionGuard.RejectRemoteMode(new[] {"--protected-default"});
        byte[] token;
        using (var exchange = LocalDiagnosticExchange.Open(true, id, session, true, out token))
        {
            Check(!exchange.IsActive && exchange.HasHandshakeTimer, "handshake pending");
            Check(Denied(() => exchange.PublishAsync(DiagnosticSignalKind.Offer, session, CancellationToken.None).GetAwaiter().GetResult()), "offer before handshake denied");
            Check(!exchange.Accept(new byte[32]), "wrong token denied");
            int successes = 0;
            Parallel.For(0, 16, _ => { if (exchange.Accept(token)) Interlocked.Increment(ref successes); });
            Array.Clear(token, 0, token.Length);
            Check(successes == 1 && !exchange.HasHandshakeTimer, "single-use concurrent handshake and timer disposed");
            Check(exchange.IsActive && !exchange.Accept(token), "replay denied");
            exchange.PublishAsync(DiagnosticSignalKind.Offer, session, CancellationToken.None).GetAwaiter().GetResult();
            exchange.PublishAsync(DiagnosticSignalKind.Answer, session, CancellationToken.None).GetAwaiter().GetResult();
            Check(exchange.ReadAsync(DiagnosticSignalKind.Offer, CancellationToken.None).GetAwaiter().GetResult() == session &&
                exchange.ReadAsync(DiagnosticSignalKind.Answer, CancellationToken.None).GetAwaiter().GetResult() == session, "in-process offer/answer exchange");
            exchange.KillSwitch();
            exchange.Close();
            Check(!exchange.IsActive && !exchange.HasHandshakeTimer && !exchange.HasIdleTimer &&
                Denied(() => exchange.ReadAsync(DiagnosticSignalKind.Offer, CancellationToken.None).GetAwaiter().GetResult()), "kill-switch closes adapter and drops descriptions");
        }
        using (var expiring = EphemeralSessionToken.Issue(TimeSpan.FromMilliseconds(100), out token))
        {
            // Observe the timer directly; do not call Pending (which also expires lazily).
            Check(SpinWait.SpinUntil(() => !expiring.HasExpiryTimer, 5000), "automatic TTL disposal");
            Check(!expiring.TryConsume(token), "expired token denied");
            Array.Clear(token, 0, token.Length);
        }
        var empty = new NetworkAllowlistGuard(null, null, null);
        Check(!empty.AllowsAddress("192.0.2.1") &&
            !empty.AllowsWssEndpoint("wss://diagnostic.example.invalid/session", "192.0.2.1") &&
            !empty.AllowsIceCandidate("candidate:x 1 udp 1 192.0.2.1 5000 typ host"), "empty network policy denies");
        var allow = new NetworkAllowlistGuard(new[] {"diagnostic.example.invalid"},
            new[] {"wss://diagnostic.example.invalid/session"}, new[] {"192.0.2.0/24", "2001:db8::/32"});
        Check(allow.AllowsWssEndpoint("wss://diagnostic.example.invalid/session", "192.0.2.1") &&
            allow.AllowsAddress("2001:db8::1") &&
            !allow.AllowsWssEndpoint("wss://diagnostic.example.invalid/session", "198.51.100.1") &&
            !allow.AllowsWssEndpoint("wss://diagnostic.example.invalid/other", "192.0.2.1") &&
            !allow.AllowsWssEndpoint("wss://user@diagnostic.example.invalid/session", "192.0.2.1") &&
            !allow.AllowsAddress("::ffff:192.0.2.1"), "exact WSS host endpoint and peer CIDR");
        Check(allow.AllowsIceCandidate("candidate:x 1 udp 1 192.0.2.1 5000 typ host") &&
            !allow.AllowsIceCandidate("candidate:x 1 udp 1 198.51.100.1 5000 typ host") &&
            !allow.AllowsIceCandidate("candidate:x 1 tcp 1 192.0.2.1 5000 typ host") &&
            !allow.AllowsIceCandidate("candidate:x 1 udp 1 192.0.2.1 5000 typ relay") &&
            !allow.AllowsIceCandidate("candidate:x 1 udp 1 192.0.2.1 5000 typ host raddr 198.51.100.1"), "ICE denies unapproved and unsupported candidates");
        using (var idle = LocalDiagnosticExchange.Open(true, id, session, true, TimeSpan.FromMilliseconds(150), out token))
        {
            ISignalingTransport transport = idle;
            Check(idle.Accept(token) && transport.IsActive, "local interface handshake");
            Array.Clear(token, 0, token.Length);
            Check(SpinWait.SpinUntil(() => !idle.HasIdleTimer, 5000), "idle timeout disposes actual timer");
            Check(!idle.IsActive && !idle.HasHandshakeTimer && Denied(() => idle.ReadAsync(DiagnosticSignalKind.Offer, CancellationToken.None).GetAwaiter().GetResult()), "idle expiry revokes access");
        }
        using (var pending = LocalDiagnosticExchange.Open(true, id, session, true, out token))
        {
            pending.Close();
            Check(!pending.IsActive && !pending.HasHandshakeTimer && !pending.HasIdleTimer &&
                !pending.Accept(token), "close during handshake releases timer and proof");
            Array.Clear(token, 0, token.Length);
        }
        Check(DiagnosticSessionController.SelfTest(), "default-off controller, close and irreversible kill switch");
        Check(AuthGuard.AuthorizeLocal(session, false, true, true, null, 0, IntPtr.Zero, null, null, false, false, false) == null &&
            AuthGuard.AuthorizeLocal(session, true, false, true, null, 0, IntPtr.Zero, null, null, false, false, false) == null &&
            AuthGuard.AuthorizeLocal(session, true, true, true, null, 0, IntPtr.Zero, null, null, null, false, false) == null,
            "missing consent, fresh local proof or known auth state denied");
        Check(!AuthGuard.AllowsTarget(false, null, 0, IntPtr.Zero, null, null, false, false, false) &&
            !AuthGuard.AllowsTarget(true, "SUPRA.Inventory.WebView2Host", 0, IntPtr.Zero, null, null, false, false, false) &&
            !AuthGuard.AllowsTarget(true, null, 1, IntPtr.Zero, null, null, false, false, false) &&
            !AuthGuard.AllowsTarget(true, null, 0, new IntPtr(1), null, null, false, false, false) &&
            !AuthGuard.AllowsTarget(true, null, 0, IntPtr.Zero, "data", null, false, false, false) &&
            !AuthGuard.AllowsTarget(true, null, 0, IntPtr.Zero, null, "profile", false, false, false) &&
            !AuthGuard.AllowsTarget(true, null, 0, IntPtr.Zero, null, null, true, false, false) &&
            !AuthGuard.AllowsTarget(true, null, 0, IntPtr.Zero, null, null, false, true, false) &&
            !AuthGuard.AllowsTarget(true, null, 0, IntPtr.Zero, null, null, false, false, true),
            "deny all OS/browser/profile targets, auth and cross-origin/password state");
        var localAuth = AuthGuard.AuthorizeLocal(session, true, true, true,
            null, 0, IntPtr.Zero, null, null, false, false, false);
        Check(Denied(() => WssDiagnosticTransport.OpenAsync(false, session, localAuth,
            CancellationToken.None).GetAwaiter().GetResult()), "disabled WSS denies");
        Check(Denied(() => WssDiagnosticTransport.OpenAsync(true, session, localAuth,
            CancellationToken.None).GetAwaiter().GetResult()), "no approved WSS endpoint or peer proof denies");
        const string challenge = "dGhlIHNhbXBsZSBub25jZQ==";
        const string upgrade = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
        Check(WssDiagnosticTransport.ValidateUpgradeResponse(upgrade, challenge) &&
            !WssDiagnosticTransport.ValidateUpgradeResponse(upgrade.Replace("101", "302"), challenge) &&
            !WssDiagnosticTransport.ValidateUpgradeResponse(upgrade.Replace("s3pPL", "wrong"), challenge) &&
            !WssDiagnosticTransport.ValidateUpgradeResponse(upgrade.Replace("Connection: Upgrade", "Connection: Upgrade\r\nSec-WebSocket-Extensions: x"), challenge),
            "strict RFC6455 upgrade and redirect/extension rejection");
        using (var typed = LocalDiagnosticExchange.Open(true, id, session, true, out token))
        {
            Check(typed.Accept(token), "typed transport local proof");
            Array.Clear(token, 0, token.Length);
            ISignalingTransport common = typed;
            common.PublishAsync(DiagnosticSignalKind.Offer, session, CancellationToken.None).GetAwaiter().GetResult();
            common.PublishAsync(DiagnosticSignalKind.Answer, session, CancellationToken.None).GetAwaiter().GetResult();
            Check(common.ReadAsync(DiagnosticSignalKind.Offer, CancellationToken.None).GetAwaiter().GetResult() == session &&
                common.ReadAsync(DiagnosticSignalKind.Answer, CancellationToken.None).GetAwaiter().GetResult() == session,
                "typed data-free signaling interface");
            Check(Denied(() => DiagnosticSignal.Decode(DiagnosticSignalKind.Offer, "arbitrary payload")),
                "unstructured remote data denied");
        }
        Check(Denied(() => LocalDiagnosticExchange.Open(true, id, Guid.Empty, true, out _)), "empty session denied");
        using (var mismatch = LocalDiagnosticExchange.Open(true, id, session, true, out token))
        {
            Check(mismatch.Accept(token), "session bound handshake");
            Array.Clear(token, 0, token.Length);
            Check(Denied(() => mismatch.PublishAsync(DiagnosticSignalKind.Offer, Guid.NewGuid(), CancellationToken.None).GetAwaiter().GetResult()) &&
                !mismatch.IsActive && !mismatch.HasIdleTimer, "wrong session revokes transport");
        }
        using (var replay = LocalDiagnosticExchange.Open(true, id, session, true, out token))
        {
            Check(replay.Accept(token), "replay test handshake");
            Array.Clear(token, 0, token.Length);
            replay.PublishAsync(DiagnosticSignalKind.Offer, session, CancellationToken.None).GetAwaiter().GetResult();
            Check(Denied(() => replay.PublishAsync(DiagnosticSignalKind.Offer, session, CancellationToken.None).GetAwaiter().GetResult()) &&
                !replay.IsActive && !replay.HasIdleTimer, "duplicate offer revokes transport");
        }
        using (var replayRead = LocalDiagnosticExchange.Open(true, id, session, true, out token))
        {
            Check(replayRead.Accept(token), "read replay test handshake");
            Array.Clear(token, 0, token.Length);
            replayRead.PublishAsync(DiagnosticSignalKind.Offer, session, CancellationToken.None).GetAwaiter().GetResult();
            replayRead.ReadAsync(DiagnosticSignalKind.Offer, CancellationToken.None).GetAwaiter().GetResult();
            Check(Denied(() => replayRead.ReadAsync(DiagnosticSignalKind.Offer, CancellationToken.None).GetAwaiter().GetResult()) &&
                !replayRead.IsActive && !replayRead.HasIdleTimer, "duplicate read revokes transport");
        }
        Console.WriteLine("E542_LOCAL_CORE_PASS_NO_NETWORK_OR_CAPTURE");
    }
}
