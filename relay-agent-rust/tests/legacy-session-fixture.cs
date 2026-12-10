// Test-only transport and session DTO for compiling the exact v195
// FirestoreAgentSessionGate.cs. This file is never part of either Agent.
// Only a synthetic loopback endpoint is reachable; no real token or provider.
using System;
using System.IO;
using System.Net;
using System.Text;

namespace SupraInventoryRelayAgent
{
    internal sealed class AgentSession
    {
        public string IdToken;
        public string UserId;
        public string AppUserId;
        public string Role;
        public string BaseRole;
    }
    internal static class AgentConfig
    {
        internal const string FirestoreDocumentsBaseUrl =
            "https://firestore.googleapis.com/v1/projects/supra-inventory-beta/databases/(default)/documents";
    }
    internal static class FirestoreHttpTransport
    {
        internal static int Port;
        internal static string SendJson(string method, string url, string token, string body,
            string userAgent, int timeout, bool retrySafeRead, Action<string> log, string component)
        {
            var prefix = AgentConfig.FirestoreDocumentsBaseUrl + "/relay_poc_agent_sessions/";
            if (!url.StartsWith(prefix, StringComparison.Ordinal) ||
                !token.StartsWith("synthetic-", StringComparison.Ordinal) ||
                userAgent != "Agent-Auto-Confirm-Pick-Pack/D098" || timeout != 8000 ||
                retrySafeRead != (method == "GET") ||
                (method != "GET" && method != "PATCH" && method != "DELETE"))
                throw new InvalidOperationException("FIXTURE_SCOPE_DENIED");
            var path = url.Substring(prefix.Length);
            var target = new Uri("http://127.0.0.1:" + Port + "/relay_poc_agent_sessions/" + path);
            if (target.Host != "127.0.0.1" || target.Port != Port || target.Scheme != "http")
                throw new InvalidOperationException("FIXTURE_SCOPE_DENIED");
            var req = (HttpWebRequest)WebRequest.Create(target);
            req.Method = method;
            req.Proxy = null;
            req.AllowAutoRedirect = false;
            req.KeepAlive = false;
            req.Timeout = 5000;
            req.ReadWriteTimeout = 5000;
            req.ServicePoint.Expect100Continue = false;
            req.Headers[HttpRequestHeader.Authorization] = "Bearer " + token;
            if (body != null)
            {
                var bytes = Encoding.UTF8.GetBytes(body);
                req.ContentType = "application/json";
                req.ContentLength = bytes.Length;
                using (var stream = req.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
            }
            using (var response = (HttpWebResponse)req.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
                return reader.ReadToEnd();
        }
    }
    internal static class MixedSessionFixture
    {
        private static int Main(string[] args)
        {
            int port;
            if (args.Length != 5 || !int.TryParse(args[0], out port) || port < 1024 || port > 65535 ||
                (args[2] != "uid-a" && args[2] != "uid-b" && args[2] != "uid-race") ||
                args[3] != "legacy-instance" ||
                (args[4] != "ADMIN" && args[4] != "PICKPACK_ADMIN" && args[4] != "PICKER"))
                return 2;
            FirestoreHttpTransport.Port = port;
            var session = new AgentSession { UserId = args[2], AppUserId = args[2],
                IdToken = "synthetic-" + args[2], Role = args[4], BaseRole = args[4] };
            var gate = new FirestoreAgentSessionGate(null);
            try
            {
                switch (args[1])
                {
                    case "claim":
                    case "force":
                        var result = gate.Claim(session, args[3], args[1] == "force");
                        Console.WriteLine(result.Claimed ? "CLAIMED" :
                            result.Conflict ? "CONFLICT:" + result.ExistingAgentInstanceId : "FAILED");
                        return result.Claimed || result.Conflict ? 0 : 3;
                    case "current":
                        Console.WriteLine(gate.IsCurrent(session, args[3]) ? "CURRENT" : "NOT_CURRENT");
                        return 0;
                    case "release":
                        gate.Release(session, args[3]);
                        Console.WriteLine("RELEASE_ATTEMPTED");
                        return 0;
                    default: return 2;
                }
            }
            catch (InvalidOperationException)
            {
                // Only the explicit denied-role test treats this as success.
                if (args[4] == "PICKER") { Console.WriteLine("DENIED"); return 0; }
                return 4;
            }
            catch { return 5; } // Never emit request bodies, tokens or machine names.
        }
    }
}
