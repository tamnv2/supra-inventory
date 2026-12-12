using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace SupraInventoryRemoteDiagnostics
{
    // Code-only, data-free WSS contract. No actual endpoint is registered.
    // Runtime configuration can select only an explicitly registered endpoint;
    // it cannot create or expand the registration. No proxy or route fallback.
    public sealed class WssDiagnosticTransport : ISignalingTransport
    {
        public const string TransportId = "d173-e542-wss-diagnostic-v1";
        public const string EndpointVariable = "SUPRA_D173_E542_WSS_ENDPOINT";
        public const string PeerAddressVariable = "SUPRA_D173_E542_WSS_PEER_IP";
        private static readonly NetworkAllowlistGuard RegisteredEndpoints =
            new NetworkAllowlistGuard(null, null, null);
        private static readonly TimeSpan OperationLimit = TimeSpan.FromSeconds(10);
        private static readonly TimeSpan IdleLimit = TimeSpan.FromMinutes(2);
        private readonly object gate = new object();
        private readonly Guid sessionId;
        private TcpClient tcp;
        private SslStream tls;
        private WebSocket socket;
        private Timer idleTimer;
        private long deadline;
        private readonly long absoluteDeadline;
        private bool offerSent, offerReceived, answerSent, answerReceived;
        private int sendBusy, receiveBusy;
        private long payloadBytes;

        private WssDiagnosticTransport(Guid id, TcpClient tcp, SslStream tls, WebSocket socket)
        {
            sessionId = id; this.tcp = tcp; this.tls = tls; this.socket = socket;
            absoluteDeadline = Stopwatch.GetTimestamp() + 120L * Stopwatch.Frequency;
            idleTimer = new Timer(OnIdle, null, Timeout.Infinite, Timeout.Infinite);
            try { lock (gate) TouchLocked(); }
            catch { Close(); throw; }
        }

        // No caller may override the empty registered policy. A future approved
        // release must register the exact endpoint and verified network/peer
        // authority before any cross-device activation. Local proof alone is not
        // peer authentication; the current contract therefore denies activation.
        public static Task<WssDiagnosticTransport> OpenAsync(bool enabled, Guid id,
            LocalDiagnosticAuthorization localAuthorization, CancellationToken cancellationToken)
        {
            if (!enabled || localAuthorization == null || id == Guid.Empty)
                throw new InvalidOperationException("Diagnostic transport denied.");
            var endpointText = Environment.GetEnvironmentVariable(EndpointVariable);
            var peerText = Environment.GetEnvironmentVariable(PeerAddressVariable);
            if (!RegisteredEndpoints.AllowsWssEndpoint(endpointText, peerText))
                throw new InvalidOperationException("Diagnostic endpoint not registered.");
            // Explicit peer and eligible-route proof is not implemented or
            // registered for this deployment. Never initiate a production socket.
            throw new InvalidOperationException("Diagnostic peer/route authorization unavailable.");
        }

        // Implementation for a future separately authorized connection. Private,
        // unreachable from current runtime until endpoint and peer/route gates
        // are implemented and reviewed. No system proxy bypass: a route requiring
        // a proxy is denied rather than using an alternative transport.
        private static async Task<WssDiagnosticTransport> ConnectRegisteredAsync(Guid id,
            Uri endpoint, IPAddress peer, CancellationToken cancellationToken)
        {
            var proxy = WebRequest.DefaultWebProxy;
            var https = new UriBuilder(endpoint) { Scheme = "https", Port = endpoint.Port > 0 ? endpoint.Port : 443 }.Uri;
            if (proxy != null && !proxy.IsBypassed(https))
                throw new InvalidOperationException("Diagnostic route denied.");
            var port = https.Port;
            TcpClient client = null;
            SslStream stream = null;
            WebSocket ws = null;
            try
            {
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
                {
                    timeout.CancelAfter(OperationLimit);
                    client = new TcpClient(peer.AddressFamily);
                    using (timeout.Token.Register(() => { try { client.Close(); } catch { } }))
                    {
                        await client.ConnectAsync(peer, port).ConfigureAwait(false);
                        var actual = client.Client.RemoteEndPoint as IPEndPoint;
                        if (actual == null || !actual.Address.Equals(peer) || actual.Port != port ||
                            !RegisteredEndpoints.AllowsWssEndpoint(endpoint.AbsoluteUri, actual.Address.ToString()))
                            throw new InvalidOperationException("Diagnostic peer mismatch.");
                        stream = new SslStream(client.GetStream(), false);
                        await stream.AuthenticateAsClientAsync(endpoint.IdnHost, null,
                            SslProtocols.Tls12, true).ConfigureAwait(false);
                        await UpgradeAsync(stream, endpoint, port, timeout.Token).ConfigureAwait(false);
                        timeout.Token.ThrowIfCancellationRequested();
                        ws = WebSocket.CreateClientWebSocket(stream, null, 4096, 4096,
                            TimeSpan.Zero, false, WebSocket.CreateClientBuffer(4096, 4096));
                    }
                    timeout.Token.ThrowIfCancellationRequested();
                    var result = new WssDiagnosticTransport(id, client, stream, ws);
                    client = null; stream = null; ws = null;
                    return result;
                }
            }
            finally
            {
                try { if (ws != null) ws.Dispose(); }
                finally { try { if (stream != null) stream.Dispose(); }
                    finally { if (client != null) client.Close(); } }
            }
        }

        private static async Task UpgradeAsync(Stream stream, Uri endpoint, int port, CancellationToken cancellationToken)
        {
            var nonce = new byte[16];
            using (var random = RandomNumberGenerator.Create()) random.GetBytes(nonce);
            var key = Convert.ToBase64String(nonce);
            Array.Clear(nonce, 0, nonce.Length);
            var path = endpoint.PathAndQuery;
            var host = endpoint.IdnHost + (port == 443 ? "" : ":" + port);
            if (string.IsNullOrEmpty(path) || path[0] != '/' || path.IndexOfAny(new[] {'\r','\n'}) >= 0)
                throw new InvalidOperationException("Invalid diagnostic endpoint path.");
            var request = Encoding.ASCII.GetBytes("GET " + path + " HTTP/1.1\r\nHost: " + host +
                "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n" +
                "Sec-WebSocket-Key: " + key + "\r\n\r\n");
            await stream.WriteAsync(request, 0, request.Length, cancellationToken).ConfigureAwait(false);
            await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
            var header = new byte[8192];
            var count = 0;
            while (count < header.Length)
            {
                if (await stream.ReadAsync(header, count, 1, cancellationToken).ConfigureAwait(false) != 1)
                    throw new IOException("Diagnostic upgrade closed.");
                count++;
                if (count >= 4 && header[count-4] == 13 && header[count-3] == 10 &&
                    header[count-2] == 13 && header[count-1] == 10)
                {
                    if (!ValidateUpgradeResponse(Encoding.ASCII.GetString(header, 0, count), key))
                        throw new InvalidOperationException("Diagnostic upgrade denied.");
                    return;
                }
            }
            throw new InvalidOperationException("Diagnostic upgrade header too large.");
        }

        public static bool ValidateUpgradeResponse(string response, string key)
        {
            if (response == null || key == null || response.Length > 8192 ||
                !response.EndsWith("\r\n\r\n", StringComparison.Ordinal)) return false;
            var lines = response.Substring(0, response.Length - 4).Split(new[] {"\r\n"}, StringSplitOptions.None);
            if (lines.Length < 4 || !(lines[0] == "HTTP/1.1 101" ||
                lines[0].StartsWith("HTTP/1.1 101 ", StringComparison.Ordinal))) return false;
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 1; i < lines.Length; i++)
            {
                var colon = lines[i].IndexOf(':');
                if (colon <= 0 || char.IsWhiteSpace(lines[i][0])) return false;
                var name = lines[i].Substring(0, colon);
                if (name.Trim() != name || headers.ContainsKey(name)) return false;
                headers.Add(name, lines[i].Substring(colon + 1).Trim());
            }
            string upgrade, connection, accept;
            if (!headers.TryGetValue("Upgrade", out upgrade) ||
                !string.Equals(upgrade, "websocket", StringComparison.OrdinalIgnoreCase) ||
                !headers.TryGetValue("Connection", out connection) ||
                !headers.TryGetValue("Sec-WebSocket-Accept", out accept) ||
                headers.ContainsKey("Sec-WebSocket-Extensions") ||
                headers.ContainsKey("Sec-WebSocket-Protocol")) return false;
            bool upgraded = false;
            foreach (var item in connection.Split(','))
                if (string.Equals(item.Trim(), "upgrade", StringComparison.OrdinalIgnoreCase)) upgraded = true;
            if (!upgraded) return false;
            string expected;
            // SHA-1 is the RFC6455 upgrade challenge, not peer authentication.
            using (var sha = SHA1.Create())
                expected = Convert.ToBase64String(sha.ComputeHash(Encoding.ASCII.GetBytes(
                    key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
            return string.Equals(accept, expected, StringComparison.Ordinal);
        }

        public async Task PublishAsync(DiagnosticSignalKind kind, Guid id, CancellationToken cancellationToken)
        {
            if (id != sessionId) { Close(); throw new InvalidOperationException("Diagnostic session mismatch."); }
            var bytes = Encoding.ASCII.GetBytes(DiagnosticSignal.Encode(kind, id));
            if (Interlocked.CompareExchange(ref sendBusy, 1, 0) != 0)
                throw new InvalidOperationException("Diagnostic send already active.");
            try
            {
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
                {
                    timeout.CancelAfter(OperationLimit);
                    var current = RequireSocket();
                    lock (gate)
                    {
                        if (kind == DiagnosticSignalKind.Offer && !offerSent && !offerReceived) offerSent = true;
                        else if (kind == DiagnosticSignalKind.Answer && offerReceived && !answerSent) answerSent = true;
                        else throw new InvalidOperationException("Unexpected or replayed diagnostic send.");
                    }
                    await current.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text,
                        true, timeout.Token).ConfigureAwait(false);
                    lock (gate)
                    {
                        if (socket != current) throw new InvalidOperationException("Diagnostic transport closed.");
                        payloadBytes += bytes.Length;
                        TouchLocked();
                    }
                }
            }
            catch { Close(); throw; }
            finally { Interlocked.Exchange(ref sendBusy, 0); }
        }

        public async Task<Guid> ReadAsync(DiagnosticSignalKind kind, CancellationToken cancellationToken)
        {
            if (Interlocked.CompareExchange(ref receiveBusy, 1, 0) != 0)
                throw new InvalidOperationException("Diagnostic receive already active.");
            try
            {
                using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
                {
                    timeout.CancelAfter(OperationLimit);
                    var current = RequireSocket();
                    var bytes = new byte[64];
                    var total = 0;
                    while (total < bytes.Length)
                    {
                        var received = await current.ReceiveAsync(
                            new ArraySegment<byte>(bytes, total, bytes.Length - total), timeout.Token)
                            .ConfigureAwait(false);
                        if (received.MessageType != WebSocketMessageType.Text || received.Count == 0)
                            throw new InvalidOperationException("Diagnostic signal denied.");
                        total += received.Count;
                        if (received.EndOfMessage)
                        {
                            var id = DiagnosticSignal.Decode(kind, Encoding.ASCII.GetString(bytes, 0, total));
                            if (id != sessionId) throw new InvalidOperationException("Diagnostic session mismatch.");
                            lock (gate)
                            {
                                if (socket != current) throw new InvalidOperationException("Diagnostic transport closed.");
                                if (kind == DiagnosticSignalKind.Offer && !offerReceived && !offerSent) offerReceived = true;
                                else if (kind == DiagnosticSignalKind.Answer && offerSent && !answerReceived) answerReceived = true;
                                else throw new InvalidOperationException("Unexpected or replayed diagnostic receive.");
                                payloadBytes += total;
                                TouchLocked();
                            }
                            return id;
                        }
                    }
                    throw new InvalidOperationException("Diagnostic signal too large.");
                }
            }
            catch { Close(); throw; }
            finally { Interlocked.Exchange(ref receiveBusy, 0); }
        }

        private WebSocket RequireSocket()
        {
            lock (gate)
            {
                if (socket == null || Stopwatch.GetTimestamp() >= deadline || socket.State != WebSocketState.Open)
                {
                    CloseLocked();
                    throw new InvalidOperationException("Diagnostic transport closed.");
                }
                return socket;
            }
        }

        private void TouchLocked()
        {
            deadline = Math.Min(absoluteDeadline, Stopwatch.GetTimestamp() + (long)(IdleLimit.TotalSeconds * Stopwatch.Frequency));
            idleTimer.Change(TimeSpan.FromMilliseconds(Math.Max(1, Math.Ceiling((deadline - Stopwatch.GetTimestamp()) * 1000.0 / Stopwatch.Frequency))), Timeout.InfiniteTimeSpan);
        }

        private void OnIdle(object ignored)
        {
            lock (gate)
            {
                if (socket == null) return;
                if (Stopwatch.GetTimestamp() >= deadline) CloseLocked();
                else idleTimer.Change(TimeSpan.FromMilliseconds(Math.Max(1,
                    Math.Ceiling((deadline - Stopwatch.GetTimestamp()) * 1000.0 / Stopwatch.Frequency))),
                    Timeout.InfiniteTimeSpan);
            }
        }

        public bool IsActive
        {
            get { lock (gate) {
                if (socket != null && (Stopwatch.GetTimestamp() >= deadline ||
                    socket.State != WebSocketState.Open)) CloseLocked();
                return socket != null;
            } }
        }
        public bool HasOpenSocket { get { lock (gate) return tcp != null; } }
        public bool HasIdleTimer { get { lock (gate) return idleTimer != null; } }
        // Counts completed application payload only, not TLS/TCP overhead.
        public long CompletedPayloadBytes { get { lock (gate) return payloadBytes; } }
        public void Close() { lock (gate) CloseLocked(); }
        public void KillSwitch() { Close(); }
        public void Dispose() { Close(); }

        private void CloseLocked()
        {
            var timer = idleTimer; idleTimer = null;
            var ws = socket; socket = null;
            var stream = tls; tls = null;
            var client = tcp; tcp = null;
            if (timer != null) timer.Dispose();
            try { if (ws != null) { try { ws.Abort(); } finally { ws.Dispose(); } } }
            finally { try { if (stream != null) stream.Dispose(); }
                finally { if (client != null) client.Close(); } }
        }
    }
}
