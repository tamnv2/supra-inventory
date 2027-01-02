using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace SupraInventoryRelayAgent
{
    internal sealed class AgentLogUploadBridge
    {
        private const int PendingSchemaVersion = 3;
        private const long DirtyCheckpointMs = 6L * 60L * 60L * 1000L;
        private const long SizeCheckpointBytes = 2L * 1024L * 1024L;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
        private readonly Func<AgentSession> _sessionProvider;
        private readonly string _instanceId;
        private readonly string _checkpointFile;
        private readonly string _pendingDir;
        private readonly string _cleanExitFile;
        private readonly string _retryStateFile;
        private readonly Action<string> _log;
        private readonly object _sealGate = new object();
        private readonly object _errorGate = new object();
        private readonly Dictionary<string, ErrorBurstState> _errorBursts =
            new Dictionary<string, ErrorBurstState>(StringComparer.Ordinal);
        private readonly DateTime _processStartedLocal = DateTime.Now;
        private long _lastSealWrittenBytes;
        private DateTime _nextUploadAttemptUtc = DateTime.MinValue;
        internal Func<DateTime> UtcNowProvider = () => DateTime.UtcNow;
        internal Func<AgentSession, Dictionary<string, object>, UploadAttempt> TransportOverride = null;
        private int _uploadInFlight;
        private int _uploadFailureStreak;
        private DateTime _lastUploadSuccessLocal = DateTime.MinValue;
        private string _lastScheduledSlot = "";
        private int _scheduledUploadRunning;
        private const int MaxTimedAttemptsPerSlot = 4;
        private int _scheduledRetryAttempts;
        private DateTime _errorWindowStartedUtc = DateTime.MinValue;
        private int _errorWindowSent;
        private const int MaxImmediateErrorsPerWindow = 6;
        private static readonly TimeSpan ErrorFingerprintWindow = TimeSpan.FromMinutes(10);
        private static readonly TimeSpan ErrorGlobalWindow = TimeSpan.FromMinutes(10);
        private static readonly Regex ErrorGuidPattern = new Regex(@"(?i)\b[0-9a-f]{8}-[0-9a-f-]{20,}\b", RegexOptions.Compiled);
        private static readonly Regex ErrorHexPattern = new Regex(@"(?i)\b[0-9a-f]{12,}\b", RegexOptions.Compiled);
        private static readonly Regex ErrorNumberPattern = new Regex(@"\b\d{2,}\b", RegexOptions.Compiled);
        private static readonly Regex ErrorSpacePattern = new Regex(@"\s+", RegexOptions.Compiled);

        private sealed class ErrorBurstState
        {
            internal DateTime LastSentUtc = DateTime.MinValue;
            internal int Suppressed;
            internal bool IncidentOpen;
        }

        // Owner R3 (2027-01-02): a request that would start inside the VN
        // 00:00-05:00 quiet window is never sent. It stays durably spooled and is
        // re-armed once for the next VN 05:00 normal turn, with no retry inside the
        // window. Everything else in this class (durable sealing, ACK/receipt
        // handling, pruning and local log viewing) keeps working as before.
        internal enum UploadAttempt { Sent, Failed, QuietHoursDeferred, RateLimited }

        private DateTime UtcNow()
        {
            return UtcNowProvider != null ? UtcNowProvider() : DateTime.UtcNow;
        }

        private bool IsRetryStateOrTempFile(string path)
        {
            var name = Path.GetFileName(path);
            if (string.IsNullOrEmpty(name)) return true;
            if (string.Equals(name, "retry-state.json", StringComparison.OrdinalIgnoreCase)) return true;
            if (name.StartsWith("retry-state.json.", StringComparison.OrdinalIgnoreCase) &&
                name.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase)) return true;
            if (name.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private string[] ListPendingBundleFiles()
        {
            if (!Directory.Exists(_pendingDir)) return new string[0];
            return Directory.GetFiles(_pendingDir, "*.json")
                .Where(path => !IsRetryStateOrTempFile(path))
                .ToArray();
        }

        internal AgentLogUploadBridge(
            Func<AgentSession> sessionProvider,
            string instanceId,
            string checkpointFile,
            Action<string> log)
        {
            _sessionProvider = sessionProvider;
            _instanceId = instanceId ?? "";
            _checkpointFile = checkpointFile ?? "";
            _log = log ?? delegate { };
            var root = Path.GetDirectoryName(_checkpointFile);
            if (string.IsNullOrWhiteSpace(root)) root = AppDomain.CurrentDomain.BaseDirectory;
            _pendingDir = Path.Combine(root, "agent-log-pending");
            _cleanExitFile = Path.Combine(root, "agent-log-clean-exit.marker");
            _retryStateFile = Path.Combine(_pendingDir, "retry-state.json");
            try { Directory.CreateDirectory(_pendingDir); } catch { }
            LoadRetryState();
            MigratePendingV2ToV3();
            if (ReadCheckpoint() == DateTime.MinValue) WriteCheckpoint(FloorToLogMillisecond(_processStartedLocal));
            _lastSealWrittenBytes = AgentDiagnostics.TotalBytesWritten;
        }

        // Owner R3 / GD2: fixed VN log slots 06-22 every 2h (00:00 removed so quiet
        // hours 00:00-05:00 never arm a midnight slot or burst all agents at 05:00).
        // Deterministic 0-10m stagger and durable retries preserve unsent evidence.
        private static readonly int[] DeliverySlots =
            { 600, 800, 1000, 1200, 1400, 1600, 1800, 2000, 2200 };
        internal static int SlotStaggerSeconds(string slotId, string instanceId)
        {
            uint hash = 2166136261;
            foreach (var ch in (slotId ?? "") + "|" + (instanceId ?? "")) { hash ^= ch; hash *= 16777619; }
            return (int)(hash % 601);
        }
        internal static DateTime NextStaggeredMorningSlotUtc(DateTime vnClock, string instanceId)
        {
            var day = vnClock.Date;
            var slotId = day.ToString("yyyyMMdd", CultureInfo.InvariantCulture) + "-0600";
            var nominal = day.AddHours(6).AddSeconds(SlotStaggerSeconds(slotId, instanceId));
            return D167SkuSchedule.VNLocalToUtc(nominal);
        }
        private string DueSlot(DateTime now)
        {
            var current=now.Hour*100+now.Minute;
            if (current < DeliverySlots[0]) return "";
            var slot = DeliverySlots[0];
            foreach(var candidate in DeliverySlots)
                if(candidate<=current)slot=candidate;
            var day=now.Date;
            var id=day.ToString("yyyyMMdd",CultureInfo.InvariantCulture)+"-"+
                slot.ToString("0000",CultureInfo.InvariantCulture);
            var nominal=day.AddHours(slot/100).AddMinutes(slot%100);
            return now<nominal.AddSeconds(SlotStaggerSeconds(id,_instanceId))?"":id;
        }

        internal bool ShouldRunScheduledOrRetry()
        {
            var slot = DueSlot(D167SkuSchedule.VNNow());
            if (string.IsNullOrEmpty(slot)) return false;
            if (Volatile.Read(ref _scheduledUploadRunning) != 0) return false;
            if (!string.Equals(_lastScheduledSlot, slot, StringComparison.Ordinal)) return true;
            return _scheduledRetryAttempts < MaxTimedAttemptsPerSlot &&
                   _nextUploadAttemptUtc != DateTime.MinValue &&
                   UtcNow() >= _nextUploadAttemptUtc;
        }

        internal void TryQueueScheduledSnapshot()
        {
            if (Interlocked.CompareExchange(ref _scheduledUploadRunning, 1, 0) != 0) return;
            try
            {
                var slot = DueSlot(D167SkuSchedule.VNNow());
                if (string.IsNullOrEmpty(slot)) return;
                var first = !string.Equals(_lastScheduledSlot, slot, StringComparison.Ordinal);
                if (!first && !ShouldRetrySlot()) return;
                if (first)
                {
                    _lastScheduledSlot = slot;
                    _scheduledRetryAttempts = 0;
                    SealFromCheckpoint("checkpoint", "SCHEDULE_BOUNDARY=" + slot.Substring(9));
                    if (_nextUploadAttemptUtc != DateTime.MinValue && UtcNow() < _nextUploadAttemptUtc)
                    {
                        _log("AGENT LOG scheduled=" + slot + " attempt=0 transport=DEFERRED_RATE_LIMIT" +
                            " next_retry=" + _nextUploadAttemptUtc.ToString("O", CultureInfo.InvariantCulture));
                        return;
                    }
                }
                else _scheduledRetryAttempts++;
                var session = SafeSession();
                if (UsableSession(session)) TryFlushPending(session);
                else RegisterUploadFailure();
                _log("AGENT LOG scheduled=" + slot + " attempt=" + (_scheduledRetryAttempts + 1) +
                    " transport=" + (UsableSession(session) ? "ATTEMPT" : "LOCAL_PENDING") +
                    " next_retry=" + (_nextUploadAttemptUtc == DateTime.MinValue ? "NONE" :
                        _nextUploadAttemptUtc.ToString("O", CultureInfo.InvariantCulture)));
            }
            catch (Exception ex)
            {
                RegisterUploadFailure();
                _log("AGENT LOG scheduled=LOCAL_PENDING type=" + ex.GetType().Name);
            }
            finally { Interlocked.Exchange(ref _scheduledUploadRunning, 0); }
        }

        private bool ShouldRetrySlot()
        {
            return _scheduledRetryAttempts < MaxTimedAttemptsPerSlot &&
                _nextUploadAttemptUtc != DateTime.MinValue &&
                UtcNow() >= _nextUploadAttemptUtc;
        }

        internal void TryQueueManualSnapshot()
        {
            try
            {
                var path = SealFromCheckpoint("manual", "MANUAL_SEND=true");
                var session = SafeSession();
                if (UsableSession(session)) TryFlushPending(session);
                _log(string.IsNullOrWhiteSpace(path)
                    ? "AGENT LOG manual=SKIP_EMPTY"
                    : "AGENT LOG manual=SEALED upload=" + (UsableSession(session) ? "TRY" : "LOCAL_PENDING"));
            }
            catch (Exception ex)
            {
                _log("AGENT LOG manual=LOCAL_PENDING type=" + ex.GetType().Name);
            }
        }

        internal void TryQueueGlobalSupportSnapshot(string requestId, string traceId)
        {
            try
            {
                var safeRequest = AgentDiagnostics.Sanitize(requestId ?? "");
                var safeTrace = AgentDiagnostics.Sanitize(traceId ?? "");
                var marker =
                    "GLOBAL_SUPPORT_REQUEST_ID=" + safeRequest + Environment.NewLine +
                    "TRACE_ID=" + safeTrace;
                var path = SealFromCheckpoint("manual", marker);
                var session = SafeSession();
                if (UsableSession(session))
                {
                    // Spread explicit fleet support deliveries over three minutes.
                    // This is one deferred authorized send, not a retry loop.
                    var seed=(safeRequest+"|"+_instanceId).GetHashCode() & int.MaxValue;
                    var delayMs=seed % 180001;
                    Task.Delay(delayMs).ContinueWith(_=>{
                        var current=SafeSession();
                        if(UsableSession(current))TryFlushPending(current);
                    });
                }
                _log(string.IsNullOrWhiteSpace(path)
                    ? "AGENT LOG global_support=SKIP_EMPTY request=" + safeRequest
                    : "AGENT LOG global_support=SEALED request=" + safeRequest +
                      " upload=" + (UsableSession(session) ? "TRY" : "LOCAL_PENDING"));
            }
            catch (Exception ex)
            {
                _log("AGENT LOG global_support=LOCAL_PENDING type=" + ex.GetType().Name);
            }
        }

        internal void TryQueueBoundarySnapshot(string reason)
        {
            try
            {
                var marker = "BOUNDARY_EVENT=" + AgentDiagnostics.Sanitize(reason ?? "UNKNOWN");
                var path = SealFromCheckpoint("checkpoint", marker);
                var session = SafeSession();
                _log(string.IsNullOrWhiteSpace(path)
                    ? "AGENT LOG boundary=SKIP_EMPTY reason=" + AgentDiagnostics.Sanitize(reason ?? "UNKNOWN")
                    : "AGENT LOG boundary=SEALED reason=" + AgentDiagnostics.Sanitize(reason ?? "UNKNOWN"));
            }
            catch (Exception ex)
            {
                _log("AGENT LOG boundary=LOCAL_PENDING type=" + ex.GetType().Name);
            }
        }

        internal string StatusSummary()
        {
            var pending = 0;
            try
            {
                if (Directory.Exists(_pendingDir))
                    pending = ListPendingBundleFiles().Length;
            }
            catch { }
            var last = _lastUploadSuccessLocal == DateTime.MinValue
                ? "chưa có trong phiên"
                : _lastUploadSuccessLocal.ToString("HH:mm:ss dd/MM", CultureInfo.GetCultureInfo("vi-VN"));
            return "File: agent-complete.log · gói chờ: " +
                pending.ToString(CultureInfo.InvariantCulture) +
                " · gửi R2 gần nhất: " + last;
        }

        internal void TryQueueCrashSnapshot(string crashType)
        {
            try
            {
                TryDeleteCleanExitMarker();
                var marker = "CRASH_MARKER=" + AgentDiagnostics.Sanitize(crashType ?? "UNKNOWN");
                var path = SealFromCheckpoint("crash", marker);
                var session = SafeSession();
                // Crash remains on disk; next 2-hour/manual/global delivery owns network I/O.
                if (!string.IsNullOrWhiteSpace(path)) _log("AGENT LOG seal=PASS type=crash local_only=true");
            }
            catch (Exception ex)
            {
                _log("AGENT LOG crash=LOCAL_PENDING type=" + ex.GetType().Name);
            }
        }

        internal void TryQueueErrorSnapshot(string errorType)
        {
            // Original diagnostic event already exists in agent-complete.log.
            // Do not create an upload bundle or trigger provider I/O on an error.
        }

        // Kept under the existing method name so login/DPAPI restore call sites stay
        // compatible. D158 expands it to recover any unclosed local segment and then
        // flush all sealed bundles.
        internal void TryFlushPendingCrash()
        {
            try
            {
                var session = _sessionProvider();
                if (!UsableSession(session)) return;

                var clean = File.Exists(_cleanExitFile);
                TryDeleteCleanExitMarker();
                var checkpoint = ReadCheckpoint();
                if (!clean &&
                    checkpoint != DateTime.MinValue &&
                    _processStartedLocal - checkpoint > TimeSpan.FromSeconds(15))
                {
                    var recovered = SealFromCheckpoint("recovery", "RECOVERY_PREVIOUS_UNCLEAN=true");
                    if (!string.IsNullOrWhiteSpace(recovered))
                        _log("AGENT LOG recovery=SEALED previous_session_unclean=true");
                }

                // Recovery is local-only until the next explicit send boundary.
            }
            catch (Exception ex)
            {
                _log("AGENT LOG pending=DEFER type=" + ex.GetType().Name);
            }
        }

        internal void SealLogoutAndFlush(AgentSession session)
        {
            try
            {
                SealFromCheckpoint("session", "AGENT_SESSION_FINAL=true");
                // Agent logout seals locally; next fixed slot/manual/global request delivers.
            }
            catch (Exception ex)
            {
                _log("AGENT LOG logout_seal=DEFER type=" + ex.GetType().Name);
            }
        }

        internal void SealPlannedExit(string exitKind)
        {
            try
            {
                SealFromCheckpoint(
                    string.Equals(exitKind, "windows_shutdown", StringComparison.OrdinalIgnoreCase)
                        ? "session"
                        : "session",
                    "PROCESS_EXIT=" + AgentDiagnostics.Sanitize(exitKind ?? "planned"));
                var dir = Path.GetDirectoryName(_cleanExitFile);
                if (!string.IsNullOrWhiteSpace(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(_cleanExitFile, DateTime.Now.ToString("O", CultureInfo.InvariantCulture), Encoding.ASCII);
            }
            catch { }
        }

        private string SealFromCheckpoint(string kind, string prefix)
        {
            lock (_sealGate)
            {
                // Local log lines are timestamped to millisecond precision. Use an
                // exact millisecond boundary and a half-open [since, until) range so
                // concurrent writes cannot be captured by two sealed bundles or lost
                // between the snapshot and checkpoint update.
                var now = FloorToLogMillisecond(DateTime.Now);
                var since = ReadCheckpoint();
                if (since == DateTime.MinValue) since = FloorToLogMillisecond(_processStartedLocal);

                var content = AgentDiagnostics.BuildUploadSnapshot(
                    since,
                    now,
                    string.Equals(kind, "crash", StringComparison.OrdinalIgnoreCase));
                if (!string.IsNullOrWhiteSpace(prefix))
                    content = prefix + Environment.NewLine + content;
                content = AgentDiagnostics.SanitizeBundle(content);
                // D166 log-only audit: attach local estimates to an already-sealed upload.
                // No extra logging timer, Firestore operation or Drive artifact is created.
                if (!string.IsNullOrWhiteSpace(content))
                {
                    try { content = FirestoreQuotaGuard.SnapshotUsageAudit() + Environment.NewLine + content; }
                    catch { /* never block or change normal log sealing */ }
                }
                if (string.IsNullOrWhiteSpace(content))
                {
                    WriteCheckpoint(now);
                    return "";
                }

                Directory.CreateDirectory(_pendingDir);
                var normalizedKind = NormalizeKind(kind);
                var contentHash = Sha256Hex(content);
                var firstMs = new DateTimeOffset(since).ToUnixTimeMilliseconds();
                var lastMs = new DateTimeOffset(now).ToUnixTimeMilliseconds();
                var bundleId = Sha256Hex(
                    "AGENT|" + _instanceId + "|" + Environment.MachineName + "|" +
                    firstMs.ToString(CultureInfo.InvariantCulture) + "|" +
                    lastMs.ToString(CultureInfo.InvariantCulture) + "|" + contentHash);
                var filename = normalizedKind + "_agent_" + SafeSlug(Environment.MachineName) + "_" +
                               now.ToString("yyyyMMdd_HHmmss", CultureInfo.InvariantCulture) + ".log";
                var pendingPath = Path.Combine(_pendingDir, bundleId + ".json");

                if (!File.Exists(pendingPath))
                {
                    var payload = new Dictionary<string, object>
                    {
                        { "schema_version", PendingSchemaVersion },
                        { "bundle_id", bundleId },
                        { "source", "AGENT" },
                        { "kind", normalizedKind },
                        { "file_name", filename },
                        { "machine", Environment.MachineName },
                        { "agent_instance_id", _instanceId },
                        { "first_at_ms", firstMs },
                        { "last_at_ms", lastMs },
                        { "content_sha256", contentHash },
                        { "content", content }
                    };
                    var temp = pendingPath + ".tmp";
                    File.WriteAllText(temp, _json.Serialize(payload), Encoding.UTF8);
                    if (File.Exists(pendingPath)) File.Delete(temp);
                    else File.Move(temp, pendingPath);
                }

                WriteCheckpoint(now);
                _lastSealWrittenBytes = AgentDiagnostics.TotalBytesWritten;
                return pendingPath;
            }
        }

        private long PendingBoundary(string path, string field)
        {
            try
            {
                var raw = File.ReadAllText(path, Encoding.UTF8);
                var bundle = _json.DeserializeObject(raw) as Dictionary<string, object>;
                return LongValue(bundle, field);
            }
            catch
            {
                return 0L;
            }
        }

        private void TryFlushPending(AgentSession session)
        {
            if (!UsableSession(session)) return;
            if (_nextUploadAttemptUtc != DateTime.MinValue && UtcNow() < _nextUploadAttemptUtc) return;
            if (Interlocked.CompareExchange(ref _uploadInFlight,1,0)!=0) return;
            try
            {
            // No timed retry: callers invoke this only at a permitted delivery event.
            string[] files;
            try
            {
                Directory.CreateDirectory(_pendingDir);
                files = ListPendingBundleFiles()
                    .Select(path => new
                    {
                        Path = path,
                        FirstAtMs = PendingBoundary(path, "first_at_ms"),
                        LastAtMs = PendingBoundary(path, "last_at_ms")
                    })
                    .OrderBy(item => item.FirstAtMs <= 0 ? 0L : item.FirstAtMs)
                    .ThenBy(item => item.LastAtMs <= 0 ? long.MaxValue : item.LastAtMs)
                    .ThenBy(item => item.Path, StringComparer.OrdinalIgnoreCase)
                    .Take(24)
                    .Select(item => item.Path)
                    .ToArray();
            }
            catch { return; }

            foreach (var path in files)
            {
                try
                {
                    var raw = File.ReadAllText(path, Encoding.UTF8);
                    var bundle = _json.DeserializeObject(raw) as Dictionary<string, object>;
                    var firstMs = LongValue(bundle, "first_at_ms");
                    var lastMs = LongValue(bundle, "last_at_ms");
                    if (!ValidV3Bundle(bundle) || firstMs <= 0 || lastMs <= 0 || lastMs < firstMs)
                    {
                        RegisterUploadFailure();
                        _log("AGENT LOG upload=BLOCKED_INVALID_PENDING_METADATA retry_after=" +
                             _nextUploadAttemptUtc.ToString("O", CultureInfo.InvariantCulture));
                        break;
                    }
                    // Owner R3 gate: one decision per individual request, so a batch
                    // stops starting NEW requests at 00:00 VN and keeps the rest spooled.
                    var attempt = UploadWorkerR2(session, bundle);
                    if (attempt == UploadAttempt.QuietHoursDeferred || attempt == UploadAttempt.RateLimited) break;
                    if (attempt != UploadAttempt.Sent)
                    {
                        RegisterUploadFailure();
                        break;
                    }
                    _uploadFailureStreak = 0;
                    _nextUploadAttemptUtc = DateTime.MinValue;
                    SaveRetryState();
                    File.Delete(path);
                    try
                    {
                        var uploadedThroughMs = LongValue(bundle, "last_at_ms");
                        if (uploadedThroughMs > 0)
                        {
                            var cutoff = DateTimeOffset.FromUnixTimeMilliseconds(uploadedThroughMs).LocalDateTime;
                            var removed = AgentDiagnostics.PruneUploadedThrough(cutoff);
                            _lastUploadSuccessLocal = DateTime.Now;
                            _lastSealWrittenBytes = AgentDiagnostics.TotalBytesWritten;
                            _log("AGENT LOG local_prune=PASS r2_receipt=true removed_lines=" +
                                 removed.ToString(CultureInfo.InvariantCulture));
                        }
                    }
                    catch (Exception pruneEx)
                    {
                        _log("AGENT LOG local_prune=DEFER type=" + pruneEx.GetType().Name);
                    }
                    _log("AGENT LOG upload=PASS transport=WORKER_R2 bundle=" +
                         Short(Value(bundle, "bundle_id")));
                }
                catch (Exception ex)
                {
                    RegisterUploadFailure();
                    _log("AGENT LOG upload=DEFER transport=WORKER_R2" +
                         " type=" + ex.GetType().Name +
                         " detail=" + AgentDiagnostics.Sanitize(ex.Message) +
                         " retry_after=" + _nextUploadAttemptUtc.ToString("O", CultureInfo.InvariantCulture));
                    break;
                }
            }
            }
            finally { Interlocked.Exchange(ref _uploadInFlight,0); }
        }

        private void LoadRetryState()
        {
            try
            {
                if (string.IsNullOrWhiteSpace(_retryStateFile) || !File.Exists(_retryStateFile)) return;
                var map = _json.DeserializeObject(File.ReadAllText(_retryStateFile, Encoding.UTF8)) as Dictionary<string, object>;
                if (map == null) return;
                DateTime parsed;
                if (DateTime.TryParse(Value(map, "next_upload_attempt_utc"), CultureInfo.InvariantCulture,
                        DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out parsed))
                {
                    _nextUploadAttemptUtc = parsed;
                }
                _uploadFailureStreak = (int)Math.Max(0, Math.Min(8, LongValue(map, "failure_streak")));
            }
            catch { }
        }

        private void SaveRetryState()
        {
            try
            {
                if (string.IsNullOrWhiteSpace(_retryStateFile)) return;
                Directory.CreateDirectory(_pendingDir);
                var payload = new Dictionary<string, object>
                {
                    { "next_upload_attempt_utc", _nextUploadAttemptUtc == DateTime.MinValue ? "" : _nextUploadAttemptUtc.ToString("O", CultureInfo.InvariantCulture) },
                    { "failure_streak", _uploadFailureStreak }
                };
                var temp = _retryStateFile + ".tmp";
                File.WriteAllText(temp, _json.Serialize(payload), Encoding.UTF8);
                if (File.Exists(_retryStateFile)) File.Replace(temp, _retryStateFile, null);
                else File.Move(temp, _retryStateFile);
            }
            catch { }
        }

        private DateTime ComputeBackoffUtc(int streak, DateTime utcNow)
        {
            var minutes = Math.Min(360, 15 * (1 << Math.Max(0, Math.Min(5, streak - 1))));
            var baseMs = minutes * 60.0 * 1000.0;
            var spread = baseMs * 0.2;
            uint hash = 2166136261;
            foreach (var ch in _instanceId + "|" + streak.ToString(CultureInfo.InvariantCulture)) { hash ^= ch; hash *= 16777619; }
            var jitterMs = ((hash % 10001) / 10000.0) * (spread * 2.0) - spread;
            var targetUtc = utcNow.AddMilliseconds(Math.Max(1000.0, baseMs + jitterMs));
            return ClampOutOfQuietHours(targetUtc);
        }

        private DateTime ClampOutOfQuietHours(DateTime targetUtc)
        {
            var vnZone = TimeZoneInfo.FindSystemTimeZoneById("SE Asia Standard Time");
            var vnTarget = TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(targetUtc, DateTimeKind.Utc), vnZone);
            if (AgentLogQuietHours.IsBlocked(vnTarget))
                return NextStaggeredMorningSlotUtc(vnTarget, _instanceId);
            return targetUtc;
        }

        private void SetNextUploadAttemptNotEarlierThan(DateTime candidateUtc)
        {
            var clamped = ClampOutOfQuietHours(candidateUtc);
            if (_nextUploadAttemptUtc == DateTime.MinValue || clamped > _nextUploadAttemptUtc)
                _nextUploadAttemptUtc = clamped;
        }

        private DateTime ParseRateLimitRetryUtc(HttpWebResponse response, string responseText, int streak, DateTime utcNow)
        {
            var bestUtc = DateTime.MinValue;
            var maxSafeUtc = DateTime.MaxValue.AddDays(-1);
            if (response != null)
            {
                var header = response.Headers["Retry-After"];
                if (!string.IsNullOrWhiteSpace(header))
                {
                    header = header.Trim();
                    long seconds;
                    DateTime parsedDate;
                    if (long.TryParse(header, NumberStyles.Integer, CultureInfo.InvariantCulture, out seconds) && seconds > 0)
                    {
                        var maxAddSeconds = Math.Max(0.0, (maxSafeUtc - utcNow).TotalSeconds);
                        var safeSeconds = Math.Min((double)seconds, maxAddSeconds);
                        var candidate = utcNow.AddSeconds(safeSeconds);
                        if (candidate > bestUtc) bestUtc = candidate;
                    }
                    else if (DateTime.TryParse(header, CultureInfo.InvariantCulture,
                                 DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out parsedDate) &&
                             parsedDate > utcNow)
                    {
                        var candidate = parsedDate > maxSafeUtc ? maxSafeUtc : parsedDate;
                        if (candidate > bestUtc) bestUtc = candidate;
                    }
                }
            }
            if (!string.IsNullOrWhiteSpace(responseText))
            {
                try
                {
                    var obj = _json.DeserializeObject(responseText) as Dictionary<string, object>;
                    object raw;
                    long bodySeconds;
                    if (obj != null && obj.TryGetValue("retry_after_seconds", out raw) &&
                        long.TryParse(Convert.ToString(raw, CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out bodySeconds) &&
                        bodySeconds > 0)
                    {
                        var maxAddSeconds = Math.Max(0.0, (maxSafeUtc - utcNow).TotalSeconds);
                        var safeSeconds = Math.Min((double)bodySeconds, maxAddSeconds);
                        var candidate = utcNow.AddSeconds(safeSeconds);
                        if (candidate > bestUtc) bestUtc = candidate;
                    }
                }
                catch { }
            }
            if (bestUtc <= utcNow) bestUtc = ComputeBackoffUtc(streak, utcNow);
            if (_nextUploadAttemptUtc != DateTime.MinValue && _nextUploadAttemptUtc > bestUtc)
                bestUtc = _nextUploadAttemptUtc;
            return ClampOutOfQuietHours(bestUtc);
        }

        private void RegisterUploadFailure()
        {
            // Keep failed sealed data on disk; capped exponential backoff with jitter.
            _uploadFailureStreak = Math.Min(8, _uploadFailureStreak + 1);
            SetNextUploadAttemptNotEarlierThan(ComputeBackoffUtc(_uploadFailureStreak, UtcNow()));
            SaveRetryState();
        }

        private void RegisterRateLimit(HttpWebResponse response, string responseText)
        {
            _uploadFailureStreak = Math.Min(8, _uploadFailureStreak + 1);
            SetNextUploadAttemptNotEarlierThan(ParseRateLimitRetryUtc(response, responseText, _uploadFailureStreak, UtcNow()));
            SaveRetryState();
            _log("AGENT LOG upload=DEFER reason=HTTP_429 next_retry=" +
                 _nextUploadAttemptUtc.ToString("O", CultureInfo.InvariantCulture));
        }

        // Owner R3 / GD2: quiet hours are a deferral, not a failure. Never arm a
        // fleet-wide 05:00:00 spike; merge into the next staggered 06:00 VN slot.
        private void DeferQuietHours(DateTime openUtc)
        {
            var vnZone = TimeZoneInfo.FindSystemTimeZoneById("SE Asia Standard Time");
            var vnOpen = TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(openUtc, DateTimeKind.Utc), vnZone);
            SetNextUploadAttemptNotEarlierThan(NextStaggeredMorningSlotUtc(vnOpen, _instanceId));
            SaveRetryState();
            _log("AGENT LOG upload=DEFER reason=QUIET_HOURS_VN_0000_0500 next_retry=" +
                 _nextUploadAttemptUtc.ToString("O", CultureInfo.InvariantCulture));
        }

        private UploadAttempt UploadWorkerR2(AgentSession session, Dictionary<string, object> bundle)
        {
            // Owner R3 gate: the last responsible moment before the HTTP request.
            // Every start path (batch, manual, startup, retry, flush, crash recovery,
            // logout, unload, background, replay) funnels through this one check.
            DateTime quietOpenUtc;
            if (!AgentLogQuietHours.ShouldStartRequest(AgentLogQuietHours.VnNow(), out quietOpenUtc))
            {
                DeferQuietHours(quietOpenUtc);
                return UploadAttempt.QuietHoursDeferred;
            }
            if (TransportOverride != null) return TransportOverride(session, bundle);

            var url = AgentConfig.ApiBaseUrl.TrimEnd('/') + "/api/agent/logs/upload";
            Uri parsed;
            if (!Uri.TryCreate(url, UriKind.Absolute, out parsed) ||
                !string.Equals(parsed.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            {
                _log("AGENT LOG upload=DEFER reason=WORKER_URL_NOT_CONFIGURED");
                return UploadAttempt.Failed;
            }

            var body = new Dictionary<string, object>
            {
                { "bundle_id", Value(bundle, "bundle_id") },
                { "source", "AGENT" },
                { "kind", Value(bundle, "kind") },
                { "filename", Value(bundle, "file_name") },
                { "content", Value(bundle, "content") },
                { "content_sha256", Value(bundle, "content_sha256") },
                { "first_at_ms", LongValue(bundle, "first_at_ms") },
                { "last_at_ms", LongValue(bundle, "last_at_ms") },
                { "receipt_capabilities", new[] { "archive_receipt_v2" } }
            };
            var bytes = Encoding.UTF8.GetBytes(_json.Serialize(body));
            var request = (HttpWebRequest)WebRequest.Create(parsed);
            request.Method = "POST";
            request.ContentType = "application/json; charset=utf-8";
            request.UserAgent = "Agent-Auto-Confirm-Pick-Pack/R2";
            request.Headers[HttpRequestHeader.Authorization] = "Bearer " + session.IdToken;
            request.Timeout = 15000;
            request.ReadWriteTimeout = 15000;
            request.AllowAutoRedirect = false;
            request.ContentLength = bytes.Length;
            using (var stream = request.GetRequestStream())
                stream.Write(bytes, 0, bytes.Length);
            try
            {
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    var text = reader.ReadToEnd();
                    if ((int)response.StatusCode == 429)
                    {
                        RegisterRateLimit(response, text);
                        return UploadAttempt.RateLimited;
                    }
                    if ((int)response.StatusCode < 200 || (int)response.StatusCode >= 300)
                    {
                        _log("AGENT LOG upload=DEFER reason=WORKER_HTTP_" +
                             ((int)response.StatusCode).ToString(CultureInfo.InvariantCulture));
                        return UploadAttempt.Failed;
                    }
                    var result = _json.DeserializeObject(text) as Dictionary<string, object>;
                    if (!TerminalR2Receipt(result, bundle))
                    {
                        _log("AGENT LOG upload=DEFER reason=R2_RECEIPT_MISMATCH");
                        return UploadAttempt.Failed;
                    }
                    // A request already past the gate finishes here and its ACK is applied.
                    return UploadAttempt.Sent;
                }
            }
            catch (WebException wex)
            {
                var errResp = wex.Response as HttpWebResponse;
                if (errResp != null && (int)errResp.StatusCode == 429)
                {
                    var errText = "";
                    try
                    {
                        using (var errStream = errResp.GetResponseStream())
                        if (errStream != null)
                            using (var errReader = new StreamReader(errStream, Encoding.UTF8))
                                errText = errReader.ReadToEnd();
                    }
                    catch { }
                    RegisterRateLimit(errResp, errText);
                    return UploadAttempt.RateLimited;
                }
                throw;
            }
        }

        private static bool TerminalR2Receipt(Dictionary<string, object> receipt, Dictionary<string, object> bundle)
        {
            if (receipt == null || bundle == null) return false;
            object version;
            object durable;
            long receiptVersion;
            if (!receipt.TryGetValue("receipt_version", out version) ||
                !long.TryParse(Convert.ToString(version, CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out receiptVersion) ||
                receiptVersion != 2 || !receipt.TryGetValue("durable", out durable) || !Convert.ToBoolean(durable))
                return false;
            return string.Equals(Value(receipt, "status"), "ARCHIVE_SYNCED", StringComparison.Ordinal) &&
                   string.Equals(Value(receipt, "bundle_id"), Value(bundle, "bundle_id"), StringComparison.Ordinal) &&
                   string.Equals(Value(receipt, "content_sha256"), Value(bundle, "content_sha256"), StringComparison.OrdinalIgnoreCase) &&
                   !string.IsNullOrWhiteSpace(Value(receipt, "receipt_id")) &&
                   !string.IsNullOrWhiteSpace(Value(receipt, "stored_at"));
        }

        private void MigratePendingV2ToV3()
        {
            try
            {
                if (!Directory.Exists(_pendingDir)) return;
                foreach (var path in ListPendingBundleFiles())
                {
                    try
                    {
                        var bundle = _json.DeserializeObject(File.ReadAllText(path, Encoding.UTF8)) as Dictionary<string, object>;
                        if (LongValue(bundle, "schema_version") != 2 || !ValidV2Bundle(bundle)) continue;
                        bundle["schema_version"] = PendingSchemaVersion;
                        bundle["content_sha256"] = Value(bundle, "content_hash");
                        bundle.Remove("content_hash");
                        var temp = path + ".v3.tmp";
                        File.WriteAllText(temp, _json.Serialize(bundle), Encoding.UTF8);
                        File.Replace(temp, path, null);
                    }
                    catch { /* Preserve malformed or mismatching v2 files for diagnosis. */ }
                }
            }
            catch { }
        }

        private static bool ValidV2Bundle(Dictionary<string, object> bundle)
        {
            return bundle != null &&
                   !string.IsNullOrWhiteSpace(Value(bundle, "bundle_id")) &&
                   !string.IsNullOrWhiteSpace(Value(bundle, "source")) &&
                   !string.IsNullOrWhiteSpace(Value(bundle, "kind")) &&
                   !string.IsNullOrWhiteSpace(Value(bundle, "file_name")) &&
                   LongValue(bundle, "first_at_ms") > 0 &&
                   LongValue(bundle, "last_at_ms") >= LongValue(bundle, "first_at_ms") &&
                   string.Equals(Value(bundle, "content_hash"), Sha256Hex(Value(bundle, "content")), StringComparison.OrdinalIgnoreCase);
        }

        private static bool ValidV3Bundle(Dictionary<string, object> bundle)
        {
            return bundle != null && LongValue(bundle, "schema_version") == PendingSchemaVersion &&
                   !string.IsNullOrWhiteSpace(Value(bundle, "bundle_id")) &&
                   !string.IsNullOrWhiteSpace(Value(bundle, "source")) &&
                   !string.IsNullOrWhiteSpace(Value(bundle, "kind")) &&
                   !string.IsNullOrWhiteSpace(Value(bundle, "file_name")) &&
                   string.Equals(Value(bundle, "content_sha256"), Sha256Hex(Value(bundle, "content")), StringComparison.OrdinalIgnoreCase);
        }


        private AgentSession SafeSession()
        {
            try { return _sessionProvider(); }
            catch (Exception ex)
            {
                // Keep pending files and expose only the exception type.
                // Never log the Firebase ID/refresh token or exception message.
                _log("AGENT LOG session=REFRESH_UNAVAILABLE type=" + ex.GetType().Name);
                return null;
            }
        }

        private static bool UsableSession(AgentSession session)
        {
            return session != null &&
                   !string.IsNullOrWhiteSpace(session.IdToken) &&
                   !string.IsNullOrWhiteSpace(session.AppUserId);
        }

        private void TryDeleteCleanExitMarker()
        {
            try { if (File.Exists(_cleanExitFile)) File.Delete(_cleanExitFile); } catch { }
        }

        internal void ObserveDiagnostic(string message)
        {
            if (string.IsNullOrWhiteSpace(message)) return;
            var upper = AgentDiagnostics.Sanitize(message).ToUpperInvariant();
            var recovered =
                upper.Contains("FIRESTORE CONFIRM POLL=PASS") ||
                upper.Contains("D157 FAST_PATH LISTEN=CONNECTED") ||
                upper.Contains("FIRESTORE ACK PASS") ||
                    upper.Contains("AGENT LOG UPLOAD=PASS TRANSPORT=WORKER_R2");
            if (!recovered) return;

            var closed = false;
            var suppressed = 0;
            lock (_errorGate)
            {
                ErrorBurstState state;
                if (_errorBursts.TryGetValue("GOOGLE_CONNECTIVITY", out state) && state.IncidentOpen)
                {
                    state.IncidentOpen = false;
                    suppressed = state.Suppressed;
                    state.Suppressed = 0;
                    // Recovery explicitly ends the incident. A later outage is a
                    // new incident even inside the normal 10-minute fingerprint window.
                    state.LastSentUtc = DateTime.MinValue;
                    closed = true;
                }
            }
            if (closed)
                _log("AGENT LOG incident=RECOVERED kind=GOOGLE_CONNECTIVITY suppressed=" +
                     suppressed.ToString(CultureInfo.InvariantCulture));
        }

        private static string NormalizeKind(string kind)
        {
            var value = (kind ?? "").Trim().ToLowerInvariant();
            if (value == "crash" || value == "error" || value == "recovery" ||
                value == "manual" || value == "session" || value == "checkpoint")
                return value;
            return "checkpoint";
        }

        private static string ErrorFingerprint(string value)
        {
            var next = AgentDiagnostics.Sanitize(value ?? "UNKNOWN").ToUpperInvariant();
            if (next.Contains("NAMERESOLUTIONFAILURE") ||
                next.Contains("REMOTE NAME COULD NOT BE RESOLVED") ||
                next.Contains("WEB_EXCEPTION=TIMEOUT") ||
                next.Contains("OPERATION HAS TIMED OUT") ||
                next.Contains("WEB_EXCEPTION=RECEIVEFAILURE"))
                return "GOOGLE_CONNECTIVITY";

            next = ErrorGuidPattern.Replace(next, "{GUID}");
            next = ErrorHexPattern.Replace(next, "{HEX}");
            next = ErrorNumberPattern.Replace(next, "{N}");
            next = ErrorSpacePattern.Replace(next, " ").Trim();
            if (next.Length == 0) next = "UNKNOWN";
            return next.Length <= 320 ? next : next.Substring(0, 320);
        }

        private DateTime ReadCheckpoint()
        {
            try
            {
                if (string.IsNullOrWhiteSpace(_checkpointFile) || !File.Exists(_checkpointFile)) return DateTime.MinValue;
                DateTime value;
                return DateTime.TryParseExact(
                    File.ReadAllText(_checkpointFile).Trim(),
                    "O",
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.RoundtripKind,
                    out value) ? value : DateTime.MinValue;
            }
            catch { return DateTime.MinValue; }
        }

        private void WriteCheckpoint(DateTime value)
        {
            try
            {
                var dir = Path.GetDirectoryName(_checkpointFile);
                if (!string.IsNullOrWhiteSpace(dir)) Directory.CreateDirectory(dir);
                var temp = _checkpointFile + ".tmp";
                File.WriteAllText(temp, value.ToString("O", CultureInfo.InvariantCulture), Encoding.ASCII);
                if (File.Exists(_checkpointFile)) File.Delete(_checkpointFile);
                File.Move(temp, _checkpointFile);
            }
            catch { }
        }

        private static DateTime FloorToLogMillisecond(DateTime value)
        {
            var ticks = value.Ticks - (value.Ticks % TimeSpan.TicksPerMillisecond);
            return new DateTime(ticks, value.Kind);
        }

        private static string Sha256Hex(string value)
        {
            using (var sha = SHA256.Create())
            {
                var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(value ?? ""));
                var builder = new StringBuilder(hash.Length * 2);
                foreach (var b in hash) builder.Append(b.ToString("x2", CultureInfo.InvariantCulture));
                return builder.ToString();
            }
        }

        private static string Value(Dictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) ? Convert.ToString(value, CultureInfo.InvariantCulture) ?? "" : "";
        }

        private static long LongValue(Dictionary<string, object> map, string key)
        {
            long value;
            return long.TryParse(Value(map, key), NumberStyles.Integer, CultureInfo.InvariantCulture, out value) ? value : 0L;
        }

        private static string SafeSlug(string value)
        {
            var next = new StringBuilder();
            foreach (var ch in value ?? "")
                next.Append(char.IsLetterOrDigit(ch) || ch == '-' || ch == '_' ? ch : '-');
            var result = next.ToString().Trim('-');
            return string.IsNullOrWhiteSpace(result) ? "agent" : result.Substring(0, Math.Min(48, result.Length));
        }

        private static string Short(string value)
        {
            var next = value ?? "";
            return next.Length <= 12 ? next : next.Substring(0, 12);
        }

    }
}
