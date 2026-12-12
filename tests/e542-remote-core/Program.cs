using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Reflection;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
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

    // CI-only localhost TLS fixture. The private protocol path is exercised
    // without changing the production endpoint registry or its authentication gate.
    // Neither peer is a deployed Agent, and the certificate is ephemeral.
    private static void ReadExactly(Stream stream, byte[] bytes)
    {
        for (int offset = 0; offset < bytes.Length;)
        {
            var count = stream.Read(bytes, offset, bytes.Length - offset);
            if (count == 0) throw new IOException("Unexpected fixture EOF.");
            offset += count;
        }
    }

    private static string ReadHeader(Stream stream)
    {
        var bytes = new byte[8192];
        for (int i = 0; i < bytes.Length; i++)
        {
            var next = stream.ReadByte();
            if (next < 0) throw new IOException("Fixture header EOF.");
            bytes[i] = (byte)next;
            if (i >= 3 && bytes[i-3] == 13 && bytes[i-2] == 10 &&
                bytes[i-1] == 13 && bytes[i] == 10)
                return Encoding.ASCII.GetString(bytes, 0, i+1);
        }
        throw new IOException("Fixture header too large.");
    }

    private static void ServeLoopback(TcpListener listener, X509Certificate2 cert, Guid id)
    {
        using (var tcp = listener.AcceptTcpClient())
        using (var tls = new SslStream(tcp.GetStream(), false))
        {
            tcp.ReceiveTimeout = tcp.SendTimeout = 8000;
            tls.ReadTimeout = tls.WriteTimeout = 8000;
            tls.AuthenticateAsServer(cert, false, SslProtocols.Tls12, false);
            var request = ReadHeader(tls);
            if (!request.StartsWith("GET /session HTTP/1.1\r\n", StringComparison.Ordinal))
                throw new IOException("Unexpected fixture path.");
            const string keyHeader = "Sec-WebSocket-Key: ";
            var key = request.Split(new[]{"\r\n"}, StringSplitOptions.None)
                .Single(line => line.StartsWith(keyHeader, StringComparison.Ordinal))
                .Substring(keyHeader.Length);
            string accept;
            using (var sha = SHA1.Create())
                accept = Convert.ToBase64String(sha.ComputeHash(Encoding.ASCII.GetBytes(
                    key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
            var response = Encoding.ASCII.GetBytes("HTTP/1.1 101 Switching Protocols\r\n" +
                "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+accept+"\r\n\r\n");
            tls.Write(response, 0, response.Length); tls.Flush();
            // One strictly bounded text frame, masked by the real client.
            var header = new byte[2];
            ReadExactly(tls, header);
            int length = header[1] & 127;
            if (header[0] != 0x81 || (header[1] & 128) == 0 || length < 1 || length > 64)
                throw new IOException("Unexpected fixture frame.");
            var mask = new byte[4]; var message = new byte[length];
            ReadExactly(tls, mask); ReadExactly(tls, message);
            for (int i = 0; i < length; i++) message[i] ^= mask[i%4];
            if (DiagnosticSignal.Decode(DiagnosticSignalKind.Offer, Encoding.ASCII.GetString(message)) != id)
                throw new IOException("Fixture session mismatch.");
            var answer = Encoding.ASCII.GetBytes(DiagnosticSignal.Encode(DiagnosticSignalKind.Answer, id));
            tls.WriteByte(0x81); tls.WriteByte((byte)answer.Length);
            tls.Write(answer, 0, answer.Length); tls.Flush();
            // The client must abort on a replay without transmitting a second frame.
            int next = tls.ReadByte();
            if (next >= 0) throw new IOException("Unexpected data after fixed exchange.");
        }
    }

    private static void TestLoopbackTls()
    {
        var id = Guid.NewGuid();
        using (var key = new RSACng(2048))
        {
            var req = new CertificateRequest("CN=localhost", key, HashAlgorithmName.SHA256,
                RSASignaturePadding.Pkcs1);
            using (var generated = req.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddMinutes(10)))
            using (var cert = new X509Certificate2(generated.Export(X509ContentType.Pfx), "",
                X509KeyStorageFlags.UserKeySet))
            {
                var listener = new TcpListener(IPAddress.Loopback, 0);
                listener.Start(1);
                var server = Task.Run(() => ServeLoopback(listener, cert, id));
                try
                {
                    var endpoint = new Uri("wss://localhost:"+((IPEndPoint)listener.LocalEndpoint).Port+"/session");
                    using (var tcp = new TcpClient(AddressFamily.InterNetwork))
                    using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12)))
                    {
                        tcp.Connect(IPAddress.Loopback, endpoint.Port);
                        using (var tls = new SslStream(tcp.GetStream(), false,
                            (sender, received, chain, errors) => received != null &&
                                received.GetCertHashString() == cert.GetCertHashString() &&
                                (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) == SslPolicyErrors.None))
                        {
                            tls.AuthenticateAsClient("localhost", null, SslProtocols.Tls12, false);
                            var upgrade = typeof(WssDiagnosticTransport).GetMethod("UpgradeAsync",
                                BindingFlags.NonPublic | BindingFlags.Static);
                            ((Task)upgrade.Invoke(null, new object[]{tls, endpoint, endpoint.Port, timeout.Token}))
                                .GetAwaiter().GetResult();
                            using (var socket = WebSocket.CreateClientWebSocket(tls, null, 4096, 4096,
                                TimeSpan.Zero, false, WebSocket.CreateClientBuffer(4096, 4096)))
                            using (var transport = (WssDiagnosticTransport)Activator.CreateInstance(
                                typeof(WssDiagnosticTransport), BindingFlags.NonPublic | BindingFlags.Instance,
                                null, new object[]{id, tcp, tls, socket}, null))
                            {
                                transport.PublishAsync(DiagnosticSignalKind.Offer, id, timeout.Token).GetAwaiter().GetResult();
                                Check(transport.ReadAsync(DiagnosticSignalKind.Answer, timeout.Token).GetAwaiter().GetResult() == id &&
                                    transport.CompletedPayloadBytes == DiagnosticSignal.Encode(DiagnosticSignalKind.Offer,id).Length +
                                    DiagnosticSignal.Encode(DiagnosticSignalKind.Answer,id).Length,
                                    "actual localhost TLS/WebSocket typed exchange");
                                Check(Denied(() => transport.PublishAsync(DiagnosticSignalKind.Offer, id, timeout.Token)
                                    .GetAwaiter().GetResult()) && !transport.HasOpenSocket && !transport.HasIdleTimer,
                                    "WSS duplicate offer aborts socket and timer");
                            }
                        }
                    }
                    try
                    {
                        if (!server.Wait(12000)) throw new IOException("Fixture server did not exit.");
                    }
                    catch (AggregateException e) when (e.InnerException is IOException &&
                        e.InnerException.InnerException is SocketException socketError &&
                        (socketError.SocketErrorCode == SocketError.ConnectionReset ||
                         socketError.SocketErrorCode == SocketError.ConnectionAborted))
                    { /* Expected abort of the established TLS transport. */ }
                    Check(server.IsCompleted, "loopback server exited");
                }
                finally { listener.Stop(); }
            }
        }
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
        TestLoopbackTls();
        Console.WriteLine("E542_LOOPBACK_TLS_PASS_NO_PROVIDER_OR_CAPTURE");
    }
}
