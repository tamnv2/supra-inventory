using System;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Threading;

namespace SupraInventoryRemoteDiagnostics
{
    // Single issuance, one successful consume, monotonic deadline. Never persist or log.
    public sealed class EphemeralSessionToken : IDisposable
    {
        private readonly object gate = new object();
        private byte[] digest;
        private Timer expiry;
        private readonly long deadline;
        private const int TokenBytes = 32;

        private EphemeralSessionToken(byte[] hash, TimeSpan ttl)
        {
            digest = hash;
            deadline = Stopwatch.GetTimestamp() +
                (long)Math.Ceiling(ttl.TotalSeconds * Stopwatch.Frequency);
            expiry = new Timer(_ => Dispose(), null, Timeout.Infinite, Timeout.Infinite);
            try { expiry.Change(ttl, Timeout.InfiniteTimeSpan); }
            catch { Dispose(); throw; }
        }

        public static EphemeralSessionToken Issue(TimeSpan ttl, out byte[] proof)
        {
            if (ttl <= TimeSpan.Zero || ttl > TimeSpan.FromSeconds(60))
                throw new ArgumentOutOfRangeException(nameof(ttl));
            var secret = new byte[TokenBytes];
            byte[] hash = null;
            try
            {
                using (var random = RandomNumberGenerator.Create()) random.GetBytes(secret);
                using (var sha = SHA256.Create()) hash = sha.ComputeHash(secret);
                var result = new EphemeralSessionToken(hash, ttl);
                proof = secret;
                return result;
            }
            catch
            {
                Array.Clear(secret, 0, secret.Length);
                if (hash != null) Array.Clear(hash, 0, hash.Length);
                throw;
            }
        }

        public bool Pending
        {
            get
            {
                lock (gate)
                {
                    if (Stopwatch.GetTimestamp() >= deadline) ClearLocked();
                    return digest != null;
                }
            }
        }

        public bool HasExpiryTimer { get { lock (gate) return expiry != null; } }

        public bool TryConsume(byte[] proof)
        {
            lock (gate)
            {
                if (Stopwatch.GetTimestamp() >= deadline) ClearLocked();
                if (digest == null || proof == null || proof.Length != TokenBytes) return false;
                byte[] candidate;
                using (var sha = SHA256.Create()) candidate = sha.ComputeHash(proof);
                try
                {
                    int difference = 0;
                    for (int i = 0; i < TokenBytes; i++) difference |= digest[i] ^ candidate[i];
                    if (difference != 0 || Stopwatch.GetTimestamp() >= deadline)
                    {
                        if (Stopwatch.GetTimestamp() >= deadline) ClearLocked();
                        return false;
                    }
                    ClearLocked();
                    return true;
                }
                finally { Array.Clear(candidate, 0, candidate.Length); }
            }
        }

        private void ClearLocked()
        {
            if (digest != null) { Array.Clear(digest, 0, digest.Length); digest = null; }
            var timer = expiry;
            expiry = null;
            if (timer != null) timer.Dispose();
        }

        public void Dispose() { lock (gate) ClearLocked(); }
    }
}
