using System;
using System.Collections.Generic;
using System.Globalization;
using System.Net;
using System.Net.Sockets;

namespace SupraInventoryRemoteDiagnostics
{
    // Code-only validation. This class neither resolves DNS nor opens any socket.
    // The transport must separately verify the actual peer and its authorization.
    public sealed class NetworkAllowlistGuard
    {
        private readonly HashSet<string> hosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> endpoints = new HashSet<string>(StringComparer.Ordinal);
        private readonly List<Prefix> prefixes = new List<Prefix>();

        public NetworkAllowlistGuard(IEnumerable<string> allowedHosts,
            IEnumerable<string> allowedWssEndpoints, IEnumerable<string> allowedCidrs)
        {
            foreach (var value in allowedHosts ?? new string[0])
            {
                if (string.IsNullOrWhiteSpace(value) || Uri.CheckHostName(value) != UriHostNameType.Dns ||
                    value.EndsWith(".", StringComparison.Ordinal))
                    throw new ArgumentException("Invalid exact hostname.");
                hosts.Add(value);
            }
            foreach (var value in allowedWssEndpoints ?? new string[0])
            {
                Uri endpoint;
                if (!TryEndpoint(value, out endpoint) || !hosts.Contains(endpoint.IdnHost))
                    throw new ArgumentException("Invalid exact WSS endpoint.");
                endpoints.Add(endpoint.AbsoluteUri);
            }
            foreach (var value in allowedCidrs ?? new string[0]) prefixes.Add(Prefix.Parse(value));
        }

        private static bool TryEndpoint(string value, out Uri endpoint)
        {
            endpoint = null;
            Uri parsed;
            if (string.IsNullOrEmpty(value) || !string.Equals(value, value.Trim(), StringComparison.Ordinal) ||
                !Uri.TryCreate(value, UriKind.Absolute, out parsed) ||
                parsed.Scheme != "wss" || parsed.HostNameType != UriHostNameType.Dns ||
                parsed.Host.EndsWith(".", StringComparison.Ordinal) || parsed.UserInfo.Length != 0 ||
                parsed.Fragment.Length != 0 || parsed.Query.Length != 0) return false;
            endpoint = parsed;
            return true;
        }

        private static bool TryAddress(string value, out IPAddress ip)
        {
            ip = null;
            IPAddress parsed;
            if (string.IsNullOrEmpty(value) || !IPAddress.TryParse(value, out parsed)) return false;
            if (parsed.AddressFamily == AddressFamily.InterNetwork)
            {
                if (!string.Equals(parsed.ToString(), value, StringComparison.Ordinal)) return false;
            }
            else if (parsed.AddressFamily != AddressFamily.InterNetworkV6 ||
                parsed.ScopeId != 0 || parsed.IsIPv4MappedToIPv6 || value.IndexOf('%') >= 0) return false;
            ip = parsed;
            return true;
        }

        public bool AllowsAddress(string value)
        {
            IPAddress ip;
            if (!TryAddress(value, out ip)) return false;
            foreach (var prefix in prefixes) if (prefix.Contains(ip)) return true;
            return false;
        }

        public bool AllowsWssEndpoint(string value, string verifiedPeerAddress)
        {
            Uri endpoint;
            return TryEndpoint(value, out endpoint) && hosts.Contains(endpoint.IdnHost) &&
                endpoints.Contains(endpoint.AbsoluteUri) && AllowsAddress(verifiedPeerAddress);
        }

        // Only literal UDP host candidates without extensions are supported in this
        // code-only policy. Unknown, relayed, TCP, mDNS and related addresses deny.
        public bool AllowsIceCandidate(string value)
        {
            if (string.IsNullOrEmpty(value) || value.Length > 1024 ||
                value.IndexOfAny(new[] { '\r', '\n', '\t', '\0' }) >= 0) return false;
            if (value.StartsWith("a=", StringComparison.Ordinal)) value = value.Substring(2);
            var fields = value.Split(' ');
            uint component, priority, port;
            return fields.Length == 8 && fields[0].StartsWith("candidate:", StringComparison.Ordinal) &&
                fields[0].Length > 10 &&
                uint.TryParse(fields[1], NumberStyles.None, CultureInfo.InvariantCulture, out component) &&
                component == 1 && string.Equals(fields[2], "udp", StringComparison.OrdinalIgnoreCase) &&
                uint.TryParse(fields[3], NumberStyles.None, CultureInfo.InvariantCulture, out priority) && priority > 0 &&
                AllowsAddress(fields[4]) &&
                uint.TryParse(fields[5], NumberStyles.None, CultureInfo.InvariantCulture, out port) &&
                port > 0 && port <= 65535 && fields[6] == "typ" && fields[7] == "host";
        }

        private sealed class Prefix
        {
            private readonly byte[] address;
            private readonly int bits;
            private Prefix(byte[] address, int bits) { this.address = address; this.bits = bits; }
            public static Prefix Parse(string value)
            {
                var parts = (value ?? "").Split('/');
                IPAddress ip;
                int bits;
                if (parts.Length != 2 || !TryAddress(parts[0], out ip) ||
                    !int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out bits))
                    throw new ArgumentException("Invalid CIDR.");
                var bytes = ip.GetAddressBytes();
                if (bits < 1 || bits > bytes.Length * 8) throw new ArgumentException("Invalid CIDR length.");
                // Require canonical network prefix; no silent widening of a host address.
                for (var i = bits; i < bytes.Length * 8; i++)
                    if ((bytes[i / 8] & (0x80 >> (i % 8))) != 0)
                        throw new ArgumentException("CIDR must use a network address.");
                return new Prefix(bytes, bits);
            }
            public bool Contains(IPAddress ip)
            {
                var candidate = ip.GetAddressBytes();
                if (candidate.Length != address.Length) return false;
                for (var i = 0; i < bits; i++)
                {
                    var mask = 0x80 >> (i % 8);
                    if ((candidate[i / 8] & mask) != (address[i / 8] & mask)) return false;
                }
                return true;
            }
        }
    }
}
