using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Globalization;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Google.Cloud.Firestore.V1;

namespace SupraInventoryRelayAgent
{
    internal sealed class FirestoreConfirmationWorkItem
    {
        internal string RequestId;
        internal string Suffix;
        internal string PickerUid;
        internal string LiteSenderInstance;
        internal bool IsAgentLite { get { return !string.IsNullOrEmpty(LiteSenderInstance); } }
        internal string RateIdentity { get { return IsAgentLite ? "lite:" + PickerUid : PickerUid; } }
        internal string PickerUserId;
        internal string PickerEmployeeCode;
        internal string PickerDisplayName;
        internal string PickerContractorName;
        internal long PickerSessionGeneration;
        internal long ClientSentAtMs;
        internal long CreatedAtMs;
        internal bool RecoveryAuthorized;
        internal long RecoveryProtocol;
    }

    internal sealed class FirestoreConfirmationOutcome
    {
        internal string Result = "CONFIRM_ERROR";
        internal string CacheMode = "NONE";
        internal string Route = "NONE";
        internal int Http;
        internal long OperationMs;
        internal int Matches;
        internal readonly List<string> Candidates = new List<string>();
        internal PickerRateDecision Rate = new PickerRateDecision();
        internal bool ShouldAck = true;
        internal string GuardId = "";
        internal string ResolvedPickListCode = "";
        internal string PickerContractorName = "";
        internal long RetireAtMs;
    }

    internal sealed class FirestoreConfirmationTransport
    {
        internal const int PrimaryActivePollIntervalMs = 3000;
        internal const int PrimaryInactivePollIntervalMs = 15000;
        internal const int PrimaryHotPollIntervalMs = 1000;
        internal const int HealthyListenerActiveWatchdogMs = 10000;
        internal const int HealthyListenerInactiveWatchdogMs = 30000;
        internal const int PrimaryPollIntervalMs = PrimaryActivePollIntervalMs;
        internal const int StandbyPollIntervalMs = 0;
        internal const int MaxDocumentsPerPoll = 100;
        internal const int MaxConcurrentJobs = 15;
        internal const long MaxPendingAgeMs = 35000L;
        internal const long NormalPendingAgeMs = 20000L;

        private readonly Func<AgentSession> _sessionProvider;
        private readonly Action _ensureFreshToken;
        private readonly string _instanceId;
        private readonly Func<string> _networkProvider;
        private readonly Action<string> _log;
        private readonly Action<string> _audit;
        private readonly Action _onRequest;
        private readonly Action _onResponse;
        private readonly Action<string, FirestoreConfirmationOutcome> _onDurableAck;
        private readonly Action<string> _state;
        private readonly Func<List<FirestoreConfirmationWorkItem>, Action<string, FirestoreConfirmationOutcome>, Dictionary<string, FirestoreConfirmationOutcome>> _batchHandler;
        private readonly Action<List<PickerPresenceView>, string, string> _presenceSnapshotHandler;
        private readonly Action<FirestoreConfirmationWorkItem> _pickerActivityHandler;
        private readonly Action<FirestoreConfirmationWorkItem, FirestoreConfirmationOutcome> _pickerTerminalActivityHandler;
        private readonly FirestoreAgentLeaderCoordinator _coordinator;
        private readonly Func<bool> _businessEnabled;
        private readonly Func<bool> _hasActivePda;
        private readonly Action<bool> _relayHealth;
        private long _lastPollTelemetryMs;
        private long _presenceAckSupersededCount;
        private long _presenceAckStandbySkipCount;
        private long _presenceAckDiagReportedSuperseded;
        private long _presenceAckDiagReportedStandby;
        private long _lastPresenceAckDiagnosticMs;
        private const long PresenceAckDiagnosticIntervalMs = 5L * 60L * 1000L;
        private long _lastRestPendingQueryMs;
        // One REST watchdog request at a time, completed on the existing WMS owner loop.
        // A slow HTTPS proxy must never block a newly-delivered gRPC request.
        private Task<List<PendingDocument>> _pendingRestWatchdog;
        private string _pendingRestOwnerUserId = "";
        private string _pendingRestOwnerAppUserId = "";
        private string _pendingRestOwnerGeneration = "";
        private long _hotUntilMs;
        private int _lastBusinessPendingCount;
        private string _lastOutcomeState = "";
        private const int SummaryCheckpointAckThreshold = 50;
        private const long SummaryCheckpointIntervalMs = 5L * 60L * 1000L;
        private const long SummaryCheckpointRetryMs = 60L * 1000L;
        private readonly object _summaryCheckpointGate = new object();
        private readonly HashSet<string> _summaryDirtyDays = new HashSet<string>(StringComparer.Ordinal);
        private long _summaryDirtyVersion;
        private int _summaryDirtyAckCount;
        private long _summaryCheckpointRunning;
        private long _lastSummaryCheckpointMs;
        private long _lastSummaryCheckpointAttemptMs;
        private string _summaryCheckpointGeneration = "";
        private bool _summaryRecoveryRequired = true;
        private readonly object _currentBatchGate = new object();
        private readonly Dictionary<string, FirestoreConfirmationWorkItem> _currentBatchWorks =
            new Dictionary<string, FirestoreConfirmationWorkItem>(StringComparer.Ordinal);
        private readonly object _recentTerminalGate = new object();
        private readonly Dictionary<string, long> _recentTerminalRequestIds =
            new Dictionary<string, long>(StringComparer.Ordinal);
        private const long RecentTerminalTtlMs = 60000L;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = 1024 * 1024 };

        internal FirestoreConfirmationTransport(
            Func<AgentSession> sessionProvider,
            Action ensureFreshToken,
            string instanceId,
            Func<string> networkProvider,
            Action<string> log,
            Action<string> audit,
            Action onRequest,
            Action onResponse,
            Action<string, FirestoreConfirmationOutcome> onDurableAck,
            Action<string> state,
            Func<List<FirestoreConfirmationWorkItem>, Action<string, FirestoreConfirmationOutcome>, Dictionary<string, FirestoreConfirmationOutcome>> batchHandler,
            Action<List<PickerPresenceView>, string, string> presenceSnapshotHandler,
            Action<FirestoreConfirmationWorkItem> pickerActivityHandler,
            Action<FirestoreConfirmationWorkItem, FirestoreConfirmationOutcome> pickerTerminalActivityHandler,
            FirestoreAgentLeaderCoordinator coordinator,
            Func<bool> businessEnabled,
            Func<bool> hasActivePda,
            Action<bool> relayHealth)
        {
            _sessionProvider = sessionProvider;
            _ensureFreshToken = ensureFreshToken;
            _instanceId = instanceId ?? "";
            _networkProvider = networkProvider ?? (() => "UNKNOWN");
            _log = log ?? delegate { };
            _audit = audit ?? delegate { };
            _onRequest = onRequest ?? delegate { };
            _onResponse = onResponse ?? delegate { };
            _onDurableAck = onDurableAck ?? delegate { };
            _state = state ?? delegate { };
            _batchHandler = batchHandler;
            _presenceSnapshotHandler = presenceSnapshotHandler ?? delegate { };
            _pickerActivityHandler = pickerActivityHandler ?? delegate { };
            _pickerTerminalActivityHandler = pickerTerminalActivityHandler ?? delegate { };
            _coordinator = coordinator;
            _businessEnabled = businessEnabled ?? (() => true);
            _hasActivePda = hasActivePda ?? (() => true);
            _relayHealth = relayHealth ?? delegate { };
        }

        internal bool HasActiveBatch
        {
            get { lock (_currentBatchGate) return _currentBatchWorks.Count > 0; }
        }

        internal void Run(CancellationToken token)
        {
            while (!token.IsCancellationRequested)
            {
                var waitMs = 10000;
                try
                {
                    if (!_businessEnabled())
                    {
                        _state("Relay PDA đang ngủ · xác nhận trực tiếp tại Agent vẫn hoạt động");
                        waitMs = 2000;
                    }
                    else if (_coordinator == null || !_coordinator.CanPollBusiness)
                    {
                        var role = _coordinator == null ? "FROZEN" : _coordinator.RoleName;
                        _state("Relay: " + role + " · không đọc queue PDA");
                        waitMs = _coordinator == null ? 5000 : _coordinator.BusinessPollIntervalMs;
                    }
                    else
                    {
                        _ensureFreshToken();
                        var session = _sessionProvider();
                        _coordinator.EnsureRoleCurrentBeforeBusiness(session);
                        var startedMs = NowMs();
                        var generation = _coordinator.Generation;
                        lock (_summaryCheckpointGate)
                        {
                            if (!string.Equals(_summaryCheckpointGeneration, generation, StringComparison.Ordinal))
                            {
                                _summaryCheckpointGeneration = generation ?? "";
                                _summaryRecoveryRequired = true;
                                _summaryDirtyDays.Add(FirestoreFleetMetricsClient.BusinessDayKey(DateTimeOffset.UtcNow));
                                _summaryDirtyDays.Add(FirestoreFleetMetricsClient.BusinessDayKey(DateTimeOffset.UtcNow.AddDays(-1)));
                            }
                        }

                        var processed = ProcessOnce(session);
                        AgentConnectionDiagnostics.Recovered("FIRESTORE_CONFIRM", _log);
                        QueueD157SummaryCheckpointIfDue();
                        if (processed > 0 && _lastBusinessPendingCount >= 2)
                            _hotUntilMs = NowMs() + 15000L;
                        else if (processed > 0)
                            _hotUntilMs = 0L;
                        if (NowMs() - startedMs >= FirestoreAgentLeaderCoordinator.FailoverAfterMs)
                            _coordinator.RequestRoleRefreshBeforeBusiness();
                        _relayHealth(true);
                        waitMs = _pendingRestWatchdog == null
                            ? D158RemainingPollWaitMs()
                            : 1000; // Observe completed REST in <=1s without another provider query.
                        var desiredPollMs = D158DesiredPollIntervalMs();
                        var listenerHealthy = D157PendingWakeSignal.IsConnected;
                        _state(processed > 0
                            ? (string.IsNullOrWhiteSpace(_lastOutcomeState) ? "Relay: PRIMARY · đã xử lý yêu cầu PDA" : _lastOutcomeState)
                            : (listenerHealthy
                                ? (_hasActivePda()
                                    ? "Relay: PRIMARY · realtime sẵn sàng · REST watchdog 10s"
                                    : "Relay: PRIMARY · 0 PDA · realtime sẵn sàng · REST watchdog 30s")
                                : (desiredPollMs == PrimaryHotPollIntervalMs
                                    ? "Relay: PRIMARY · HOT 1s · đang xả burst"
                                    : (desiredPollMs == 2000
                                        ? "Relay: PRIMARY · realtime đang phục hồi · REST 2s"
                                        : (desiredPollMs == PrimaryActivePollIntervalMs
                                            ? "Relay: PRIMARY · realtime lỗi · REST 3s"
                                            : "Relay: PRIMARY · 0 PDA · realtime lỗi · REST dự phòng 15s")))));
                    }
                }
                catch (WebException ex)
                {
                    waitMs = _coordinator == null ? 2000 : Math.Min(4000, Math.Max(1000, _coordinator.BusinessPollIntervalMs));
                    try { _relayHealth(false); } catch { }
                    try { _state("Relay: FIRESTORE tạm gián đoạn · giữ vai trò / đang kết nối lại"); } catch { }
                    try
                    {
                        if (AgentConnectionDiagnostics.ShouldLogFailure("FIRESTORE_CONFIRM", ex, _log))
                            _log("FIRESTORE confirm transport fail role_preserved=true retry_ms=" + waitMs +
                                 " reason=" + AgentConnectionDiagnostics.Reason(ex) + " " + Describe(ex));
                    }
                    catch { }
                }
                catch (Exception ex)
                {
                    waitMs = _coordinator == null ? 2000 : Math.Min(4000, Math.Max(1000, _coordinator.BusinessPollIntervalMs));
                    try { _relayHealth(true); } catch { }
                    try { _state("Relay: lỗi xử lý nội bộ · Firestore vẫn kết nối"); } catch { }
                    try { _log("FIRESTORE confirm logic fail transport_preserved=true retry_ms=" + waitMs + " " + Describe(ex)); } catch { }
                }

                // D157 realtime is acceleration only: it wakes this accepted REST
                // poll loop. All parsing, HA fences, WMS mutation and ACK logic remain
                // on this single pipeline.
                if (D157PendingWakeSignal.Wait(token, Math.Max(1000, waitMs))) break;
            }
        }

        private int D158DesiredPollIntervalMs()
        {
            // D162: the gRPC listener is the normal fast path. A bounded REST watchdog
            // remains below the outer PDA timeout so a silently stale stream cannot
            // strand a request, while ordinary listener-healthy periods stop paying the
            // accepted D161 3-second query cadence.
            if (D157PendingWakeSignal.IsConnected)
                return _hasActivePda() ? HealthyListenerActiveWatchdogMs : HealthyListenerInactiveWatchdogMs;
            if (NowMs() < _hotUntilMs) return PrimaryHotPollIntervalMs;
            if (!_hasActivePda()) return PrimaryInactivePollIntervalMs;
            if (FirestoreQuotaGuard.CanUseD158ResilienceRead) return 2000;
            return PrimaryActivePollIntervalMs;
        }

        private int D158RemainingPollWaitMs()
        {
            var desired = D158DesiredPollIntervalMs();
            if (_lastRestPendingQueryMs <= 0) return 1000;
            var elapsed = Math.Max(0L, NowMs() - _lastRestPendingQueryMs);
            return Math.Max(1000, desired - (int)Math.Min(desired, elapsed));
        }

        private sealed class PendingDocument
        {
            internal string Name = "";
            internal string UpdateTime = "";
            internal string Source = "";
            internal FirestoreConfirmationWorkItem Work;
            internal List<PickerPresenceView> PresenceSnapshot;
            internal string PresenceReason = "";
            internal string PresenceRemovedSessionsJson = "[]";
        }

        private int ProcessOnce(AgentSession session)
        {
            // D158 hotfix: start the accepted REST safety query on its original
            // cadence, but never make an already-delivered listener payload wait
            // behind that network round-trip. REST remains the independent fallback.
            var listenerDocs = ReadRealtimePendingDocuments();
            var fallbackMs = D158DesiredPollIntervalMs();
            var nowForPoll = NowMs();
            // D162: listener-delivered documents are processed first and immediately.
            // REST is now a watchdog while the listener is connected, and reverts to
            // the existing 1s/2s/3s/15s degraded fallback policy when it disconnects.
            var restDue = _lastRestPendingQueryMs == 0 ||
                          nowForPoll - _lastRestPendingQueryMs >= fallbackMs;
            if (restDue && fallbackMs == 2000 && !FirestoreQuotaGuard.TryReserveD158ResilienceRead())
            {
                fallbackMs = PrimaryActivePollIntervalMs;
                restDue = _lastRestPendingQueryMs == 0 ||
                          nowForPoll - _lastRestPendingQueryMs >= fallbackMs;
            }

            if (restDue && _pendingRestWatchdog == null)
            {
                _pendingRestOwnerUserId = session.UserId ?? "";
                _pendingRestOwnerAppUserId = session.AppUserId ?? "";
                _pendingRestOwnerGeneration = _coordinator == null ? "" : _coordinator.Generation;
                var watchdog = Task.Run(() => ReadPendingDocuments(session));
                _pendingRestWatchdog = watchdog;
                // Observe failures if role/session changes while the request is in flight.
                watchdog.ContinueWith(t => { var ignored = t.Exception; },
                    TaskContinuationOptions.OnlyOnFaulted);
            }

            var cycleSeen = new Dictionary<string, string>(StringComparer.Ordinal);
            var processed = 0;
            _lastBusinessPendingCount = 0;

            var listenerCanonical = CanonicalizePendingDocuments(listenerDocs, cycleSeen, "LISTEN");
            if (listenerCanonical.Count > 0)
            {
                LogPollTelemetry("D158_LISTEN_PAYLOAD", listenerDocs.Count, listenerCanonical.Count);
                processed += ProcessPendingDocuments(session, listenerCanonical);
            }

            var completedWatchdog = _pendingRestWatchdog;
            if (completedWatchdog != null && completedWatchdog.IsCompleted)
            {
                // Only the CURRENT authenticated PRIMARY generation can consume a
                // background result. Re-login, CAS handoff and stale route returns
                // cannot replay work into a different WMS owner.
                var sameOwner =
                    string.Equals(_pendingRestOwnerUserId, session.UserId ?? "", StringComparison.Ordinal) &&
                    string.Equals(_pendingRestOwnerAppUserId, session.AppUserId ?? "", StringComparison.Ordinal) &&
                    string.Equals(_pendingRestOwnerGeneration,
                        _coordinator == null ? "" : _coordinator.Generation, StringComparison.Ordinal);
                _pendingRestWatchdog = null;
                if (sameOwner)
                {
                    // Preserve the original transport exception handling on this
                    // serialized PRIMARY loop; never acknowledge from the worker task.
                    var restDocs = completedWatchdog.GetAwaiter().GetResult();
                    var restCanonical = CanonicalizePendingDocuments(restDocs, cycleSeen, "REST");
                    if (restCanonical.Count > 0)
                        processed += ProcessPendingDocuments(session, restCanonical);
                }
                else
                {
                    _log("FIRESTORE CONFIRM stale-rest-result=DROP owner_or_generation_changed=true");
                }
            }

            return processed;
        }

        private List<PendingDocument> CanonicalizePendingDocuments(
            List<PendingDocument> docs,
            Dictionary<string, string> cycleSeen,
            string source)
        {
            var result = new List<PendingDocument>();
            if (docs == null || docs.Count == 0) return result;
            if (cycleSeen == null) cycleSeen = new Dictionary<string, string>(StringComparer.Ordinal);

            foreach (var doc in docs)
            {
                if (doc == null) continue;
                var identity = CanonicalPendingIdentity(doc);
                if (string.IsNullOrWhiteSpace(identity)) continue;
                var signature = PendingBusinessSignature(doc);

                string previousSignature;
                if (cycleSeen.TryGetValue(identity, out previousSignature))
                {
                    _log("FIRESTORE CONFIRM duplicate_request=SKIP source=" + Safe(source) +
                         " identity=" + Short(identity) +
                         " metadata_conflict=" +
                         (!string.Equals(previousSignature, signature, StringComparison.Ordinal) ? "true" : "false"));
                    continue;
                }

                cycleSeen[identity] = signature;
                result.Add(doc);
            }
            return result;
        }

        private static string CanonicalPendingIdentity(PendingDocument doc)
        {
            if (doc == null) return "";
            if (doc.Work != null && !string.IsNullOrWhiteSpace(doc.Work.RequestId))
                return "JOB:" + doc.Work.RequestId;
            if (!string.IsNullOrWhiteSpace(doc.Name))
                return "DOC:" + doc.Name;
            return "";
        }

        private static string PendingBusinessSignature(PendingDocument doc)
        {
            if (doc == null) return "";
            if (doc.Work == null)
                return (doc.Source ?? "") + "|" + (doc.Name ?? "");
            var work = doc.Work;
            return (work.IsAgentLite ? "AGENT_LITE_CONFIRM_V1|" + work.LiteSenderInstance + "|" : "") + (work.RequestId ?? "") + "|" +
                   (work.Suffix ?? "") + "|" +
                   (work.PickerUid ?? "") + "|" +
                   (work.PickerUserId ?? "") + "|" +
                   work.PickerSessionGeneration.ToString(CultureInfo.InvariantCulture) + "|" +
                   work.CreatedAtMs.ToString(CultureInfo.InvariantCulture);
        }

        private int ProcessPendingDocuments(AgentSession session, List<PendingDocument> docs)
        {
            var eligible = new List<PendingDocument>();
            var processed = 0;

            foreach (var doc in docs)
            {
                if (doc == null) continue;
                if (string.Equals(doc.Source, "ANDROID_PRESENCE_V1", StringComparison.Ordinal))
                {
                    if (doc.PresenceSnapshot == null) continue;
                    _presenceSnapshotHandler(doc.PresenceSnapshot, doc.PresenceReason, doc.PresenceRemovedSessionsJson);
                    var applied = new FirestoreConfirmationOutcome
                    {
                        Result = "PRESENCE_APPLIED",
                        CacheMode = "EVENT_DRIVEN",
                        Route = "PRESENCE_SNAPSHOT",
                        Matches = doc.PresenceSnapshot.Count
                    };
                    if (_coordinator == null || !_coordinator.CanAcknowledgePresenceControl)
                    {
                        RecordPresenceAckDiagnostic(false);
                        continue;
                    }
                    if (TryAckControl(session, doc.Name, doc.UpdateTime, "picker_presence_current", applied))
                        processed++;
                    continue;
                }

                if (doc.Work == null) continue;
                if (!doc.Work.IsAgentLite) { try { _pickerActivityHandler(doc.Work); } catch { } }
                var ageMs = NowMs() - doc.Work.CreatedAtMs;
                if (doc.Work.CreatedAtMs <= 0 || ageMs > MaxPendingAgeMs ||
                    (ageMs > NormalPendingAgeMs &&
                     (_coordinator == null || doc.Work.RecoveryProtocol != 1 ||
                      !_coordinator.CanRecoverPendingRequest(doc.Work.CreatedAtMs))))
                {
                    _log("FIRESTORE CONFIRM stale-skip request=" + Short(doc.Work.RequestId) +
                         " age_ms=" + Math.Max(0L, ageMs));
                    continue;
                }
                if (!_coordinator.CanProcessJob(doc.Work.CreatedAtMs)) continue;
                eligible.Add(doc);
            }

            _lastBusinessPendingCount += eligible.Count;
            if (eligible.Count == 0) return processed;
            // D161 v107 repair: request ingress/history is allowed for an authenticated
            // degraded PRIMARY even when Web Confirm is not ready. This fence verifies
            // only current PRIMARY/generation authority. Actual WMS mutation still uses
            // VerifyPrimaryBeforeMutation inside D160MutateReady, where WMS-ready remains
            // mandatory immediately before any provider action.
            if (!_coordinator.VerifyPrimaryForBusinessIngress(session))
            {
                _log("FIRESTORE CONFIRM ingress-fence=BLOCK role_or_generation_changed=true");
                return processed;
            }

            for (var offset = 0; offset < eligible.Count; offset += MaxConcurrentJobs)
            {
                var count = Math.Min(MaxConcurrentJobs, eligible.Count - offset);
                var batch = eligible.GetRange(offset, count);
                processed += ProcessBatch(session, batch);
            }
            return processed;
        }

        private int ProcessBatch(AgentSession session, List<PendingDocument> docs)
        {
            if (docs == null || docs.Count == 0) return 0;
            var transportBatchStartedMs = NowMs();

            var works = new List<FirestoreConfirmationWorkItem>();
            var uniqueDocs = new List<PendingDocument>();
            var batchRequestIds = new HashSet<string>(StringComparer.Ordinal);
            foreach (var doc in docs)
            {
                var work = doc == null ? null : doc.Work;
                if (work == null || string.IsNullOrWhiteSpace(work.RequestId)) continue;
                if (!batchRequestIds.Add(work.RequestId))
                {
                    _log("FIRESTORE CONFIRM duplicate_request=SKIP layer=TRANSPORT_BATCH request=" + Short(work.RequestId));
                    continue;
                }
                if (IsRecentTerminalRequest(work.RequestId))
                {
                    _log("FIRESTORE CONFIRM duplicate_request=SKIP layer=D160_RECENT_TERMINAL request=" + Short(work.RequestId));
                    continue;
                }

                // A verified automatic CAS takeover may extend this SAME job,
                // never create a new request or infer WMS success. Publish a
                // one-time recovery marker to the original Picker-owned job so
                // Android may extend its wait only with server-side evidence.
                var createdAge = work.CreatedAtMs > 0 ? NowMs() - work.CreatedAtMs : long.MaxValue;
                if (createdAge >= 12000 &&
                    _coordinator != null && work.RecoveryProtocol == 1 &&
                    _coordinator.CanRecoverPendingRequest(work.CreatedAtMs))
                {
                    if (!TryGrantSameRequestRecovery(session, doc)) continue;
                    work.RecoveryAuthorized = true;
                }
                _log("FIRESTORE CONFIRM pending-found request=" + Short(work.RequestId) +
                     " picker=" + Safe(work.PickerUserId) +
                     " role=" + (_coordinator == null ? "UNKNOWN" : _coordinator.RoleName) +
                     " queue_age_ms=" + Math.Max(0L, NowMs() - work.CreatedAtMs));
                _onRequest();
                _audit((work.IsAgentLite ? "LITE_REQUEST request=" : "PDA_REQUEST request=") + Short(work.RequestId) +
                    " picker=" + Safe(work.PickerUserId) +
                    " picklist_suffix=redacted transport=FIRESTORE" +
                    " admin=" + Safe(session.AppUserId) +
                    " machine=" + Safe(Environment.MachineName) +
                    " instance=" + Short(_instanceId));
                works.Add(work);
                uniqueDocs.Add(doc);
            }
            docs = uniqueDocs;
            if (docs.Count == 0) return 0;

            var handoffNowMs = NowMs();
            var maxCreatedAgeMs = works
                .Where(work => work != null && work.CreatedAtMs > 0)
                .Select(work => Math.Max(0L, handoffNowMs - work.CreatedAtMs))
                .DefaultIfEmpty(0L)
                .Max();
            var maxClientAgeMs = works
                .Where(work => work != null)
                .Select(work =>
                {
                    var sent = work.ClientSentAtMs > 0 ? work.ClientSentAtMs : work.CreatedAtMs;
                    return sent > 0 ? Math.Max(0L, handoffNowMs - sent) : 0L;
                })
                .DefaultIfEmpty(0L)
                .Max();
            _log("D160_DIAG QUEUE phase=HANDOFF jobs=" + works.Count +
                 " max_created_age_ms=" + maxCreatedAgeMs +
                 " max_client_age_ms=" + maxClientAgeMs +
                 " transport_prepare_ms=" + Math.Max(0L, handoffNowMs - transportBatchStartedMs));

            lock (_currentBatchGate)
            {
                _currentBatchWorks.Clear();
                foreach (var work in works)
                    if (work != null && !string.IsNullOrWhiteSpace(work.RequestId))
                        _currentBatchWorks[work.RequestId] = work;
            }

            var docsByRequestId = docs
                .Where(doc => doc != null && doc.Work != null && !string.IsNullOrWhiteSpace(doc.Work.RequestId))
                .GroupBy(doc => doc.Work.RequestId, StringComparer.Ordinal)
                .ToDictionary(group => group.Key, group => group.First(), StringComparer.Ordinal);
            var earlyAcked = new HashSet<string>(StringComparer.Ordinal);
            var processed = 0;

            Action<string, FirestoreConfirmationOutcome> earlyTerminal = (requestId, outcome) =>
            {
                if (string.IsNullOrWhiteSpace(requestId) || outcome == null || !outcome.ShouldAck) return;
                if (earlyAcked.Contains(requestId)) return;
                PendingDocument doc;
                if (!docsByRequestId.TryGetValue(requestId, out doc) || doc == null || doc.Work == null) return;
                if (!TryCompleteBusinessAck(session, doc, outcome)) return;
                earlyAcked.Add(requestId);
                processed++;
                _log("FIRESTORE ACK wave=EARLY request=" + Short(requestId) +
                     " result=" + Safe(outcome.Result));
            };

            var businessStartedMs = NowMs();
            Dictionary<string, FirestoreConfirmationOutcome> outcomes;
            try
            {
                outcomes = _batchHandler == null
                    ? new Dictionary<string, FirestoreConfirmationOutcome>(StringComparer.Ordinal)
                    : _batchHandler(works, earlyTerminal);
            }
            catch (Exception ex)
            {
                _log("FIRESTORE batch business fail count=" + works.Count + " " + Describe(ex));
                outcomes = new Dictionary<string, FirestoreConfirmationOutcome>(StringComparer.Ordinal);
            }

            var businessMs = Math.Max(0L, NowMs() - businessStartedMs);
            _log("FIRESTORE CONFIRM business batch_ms=" + businessMs + " count=" + docs.Count);

            foreach (var doc in docs)
            {
                var work = doc.Work;
                if (work == null || earlyAcked.Contains(work.RequestId ?? "")) continue;
                FirestoreConfirmationOutcome outcome;
                if (outcomes == null ||
                    !outcomes.TryGetValue(work.RequestId ?? "", out outcome) ||
                    outcome == null)
                {
                    outcome = new FirestoreConfirmationOutcome { Result = "CONFIRM_ERROR" };
                }

                if (!outcome.ShouldAck)
                {
                    _log("FIRESTORE ACK deferred request=" + Short(work.RequestId) +
                         " result=" + Safe(outcome.Result));
                    continue;
                }

                if (!TryCompleteBusinessAck(session, doc, outcome))
                    continue;
                processed++;
            }

            lock (_currentBatchGate) _currentBatchWorks.Clear();
            _log("FIRESTORE CONFIRM batch count=" + docs.Count +
                 " acked=" + processed +
                 " role=" + (_coordinator == null ? "UNKNOWN" : _coordinator.RoleName));
            return processed;
        }

        private bool TryGrantSameRequestRecovery(AgentSession session, PendingDocument doc)
        {
            if (doc == null || doc.Work == null || doc.Work.RecoveryProtocol != 1 ||
                string.IsNullOrWhiteSpace(doc.UpdateTime) ||
                _coordinator == null || !_coordinator.CanRecoverPendingRequest(doc.Work.CreatedAtMs))
                return false;
            if (!_coordinator.VerifyPrimaryForBusinessIngress(session)) return false;
            var fields = new Dictionary<string, object>
            {
                { "recovery_generation", StringField(_coordinator.Generation) },
                { "recovery_agent_instance_id", StringField(_instanceId) },
                { "recovery_admin_user_id", StringField(session.AppUserId ?? "") },
                { "recovery_granted_at_ms", IntField(NowMs()) }
            };
            var url = DocumentUrl(doc.Name) + BuildMask(fields.Keys) +
                "&currentDocument.updateTime=" + Uri.EscapeDataString(doc.UpdateTime);
            try
            {
                var raw = Send("PATCH", url, session.IdToken,
                    Serialize(new Dictionary<string, object> { { "fields", fields } }),
                    false, "CONFIRM_FAILOVER_RECOVERY_PROOF");
                var body = _json.DeserializeObject(raw) as Dictionary<string, object>;
                var updated = body == null ? "" : Get(body, "updateTime");
                if (string.IsNullOrWhiteSpace(updated)) return false;
                doc.UpdateTime = updated;
                _log("FIRESTORE CONFIRM failover_proof=PASS request=" + Short(doc.Work.RequestId));
                return true;
            }
            catch (Exception ex)
            {
                _log("FIRESTORE CONFIRM failover_proof=DEFER type=" + ex.GetType().Name);
                return false;
            }
        }

        private bool TryCompleteBusinessAck(
            AgentSession session,
            PendingDocument doc,
            FirestoreConfirmationOutcome outcome)
        {
            if (doc == null || doc.Work == null || outcome == null) return false;
            var work = doc.Work;
            if (!TryAck(session, doc.Name, doc.UpdateTime, work.RequestId, outcome))
                return false;

            RememberRecentTerminalRequest(work.RequestId);
            _onResponse();
            var summaryDay = FindBusinessDay(work.RequestId);
            MarkD157SummaryDirty(summaryDay);
            try { _onDurableAck(summaryDay, outcome); } catch { }
            if (!work.IsAgentLite) { try { _pickerTerminalActivityHandler(work, outcome); } catch { } }
            _lastOutcomeState = "Relay: PRIMARY · " + UserFacingOutcome(outcome);
            return true;
        }

        internal bool IsRecentTerminalRequest(string requestId)
        {
            if (string.IsNullOrWhiteSpace(requestId)) return false;
            var now = NowMs();
            lock (_recentTerminalGate)
            {
                var expired = _recentTerminalRequestIds
                    .Where(pair => pair.Value <= now)
                    .Select(pair => pair.Key)
                    .ToList();
                foreach (var key in expired) _recentTerminalRequestIds.Remove(key);
                long until;
                return _recentTerminalRequestIds.TryGetValue(requestId, out until) && until > now;
            }
        }

        private void RememberRecentTerminalRequest(string requestId)
        {
            if (string.IsNullOrWhiteSpace(requestId)) return;
            lock (_recentTerminalGate)
                _recentTerminalRequestIds[requestId] = NowMs() + RecentTerminalTtlMs;
        }

        private FirestoreConfirmationWorkItem CurrentBatchWork(string requestId)
        {
            if (string.IsNullOrWhiteSpace(requestId)) return null;
            lock (_currentBatchGate)
            {
                FirestoreConfirmationWorkItem work;
                return _currentBatchWorks.TryGetValue(requestId, out work) ? work : null;
            }
        }

        private List<PendingDocument> ReadPendingDocuments(AgentSession session)
        {
            var cutoff = DateTime.UtcNow.AddMilliseconds(-MaxPendingAgeMs)
                .ToString("o", CultureInfo.InvariantCulture);
            var query = new Dictionary<string, object>
            {
                {
                    "structuredQuery", new Dictionary<string, object>
                    {
                        { "from", new object[] { new Dictionary<string, object> { { "collectionId", "relay_poc_jobs" } } } },
                        {
                            "where", new Dictionary<string, object>
                            {
                                {
                                    "compositeFilter", new Dictionary<string, object>
                                    {
                                        { "op", "AND" },
                                        { "filters", new object[]
                                            {
                                                new Dictionary<string, object>
                                                {
                                                    { "fieldFilter", new Dictionary<string, object>
                                                        {
                                                            { "field", new Dictionary<string, object> { { "fieldPath", "status" } } },
                                                            { "op", "EQUAL" },
                                                            { "value", StringField("PENDING") }
                                                        }
                                                    }
                                                },
                                                new Dictionary<string, object>
                                                {
                                                    { "fieldFilter", new Dictionary<string, object>
                                                        {
                                                            { "field", new Dictionary<string, object> { { "fieldPath", "created_at" } } },
                                                            { "op", "GREATER_THAN_OR_EQUAL" },
                                                            { "value", new Dictionary<string, object> { { "timestampValue", cutoff } } }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        },
                        {
                            "orderBy", new object[]
                            {
                                new Dictionary<string, object>
                                {
                                    { "field", new Dictionary<string, object> { { "fieldPath", "created_at" } } },
                                    { "direction", "ASCENDING" }
                                }
                            }
                        },
                        { "limit", MaxDocumentsPerPoll }
                    }
                }
            };

            try
            {
                var raw = SendSafeRead(
                    "POST",
                    AgentConfig.FirestoreDocumentsBaseUrl + ":runQuery",
                    session.IdToken,
                    Serialize(query));

                var rows = _json.DeserializeObject(raw) as IEnumerable;
                if (rows == null)
                    throw new InvalidOperationException("Firestore runQuery trả về JSON root không phải array.");

                var docs = new List<PendingDocument>();
                var rowCount = 0;
                foreach (var rowObj in rows)
                {
                    rowCount++;
                    var row = rowObj as Dictionary<string, object>;
                    if (row == null) continue;
                    object documentObj;
                    var document = row.TryGetValue("document", out documentObj)
                        ? documentObj as Dictionary<string, object>
                        : null;
                    var parsed = ParsePendingDocument(document);
                    if (parsed != null) docs.Add(parsed);
                }

                _lastRestPendingQueryMs = NowMs();
                FirestoreQuotaGuard.RecordReadDocuments(docs.Count, "CONFIRM_PENDING_QUERY", _log);
                LogPollTelemetry("QUERY_FRESH_ONLY", docs.Count, rowCount);
                return docs;
            }
            catch (Exception ex)
            {
                _log("FIRESTORE CONFIRM pending-query fail-closed stale_list_fallback=false type=" +
                     ex.GetType().Name + " detail=" + AgentDiagnostics.Sanitize(ex.Message));
                throw;
            }
        }

        private List<PendingDocument> ReadRealtimePendingDocuments()
        {
            var result = new List<PendingDocument>();
            foreach (var doc in D157PendingWakeSignal.DrainDocuments(MaxDocumentsPerPoll))
            {
                var parsed = ParsePendingDocument(doc);
                if (parsed != null) result.Add(parsed);
            }
            return result;
        }

        // Network-free native regression of the real parsers, not a duplicate
        // implementation. The fixture uses the Worker-written schema and the
        // unchanged Android shape, and never invokes WMS or writes Firebase.
        internal static bool SelfTestLiteTransport()
        {
            var transport = new FirestoreConfirmationTransport(null, null, "test", null, null, null, null, null,
                null, null, null, null, null, null, null, null, null, null);
            var now = DateTimeOffset.UtcNow;
            var id = "lite-" + now.ToUnixTimeMilliseconds() + "-" + new string('a', 32);
            var instance = "lite-" + new string('b', 32);
            var name = "projects/demo-lite/databases/(default)/documents/relay_poc_jobs/" + id;
            var fields = new Dictionary<string, object> {
                {"source",StringField("AGENT_LITE_CONFIRM_V1")},{"request_id",StringField(id)},
                {"status",StringField("PENDING")},{"suffix",StringField("12345")},
                {"sender_uid",StringField("test-uid")},{"sender_user_id",StringField("test-user")},
                {"sender_agent_instance_id",StringField(instance)},{"sender_employee_code",StringField("test-code")},
                {"sender_display_name",StringField("test-name")},{"client_sent_at_ms",IntField(now.ToUnixTimeMilliseconds())},
                {"recovery_protocol",IntField(1)},{"created_at",new Dictionary<string,object>{{"timestampValue",now.ToString("o",CultureInfo.InvariantCulture)}}}
            };
            var rest = new Dictionary<string, object>{{"name",name},{"updateTime",now.ToString("o",CultureInfo.InvariantCulture)},{"fields",fields}};
            var grpc = new Google.Cloud.Firestore.V1.Document {Name=name,UpdateTime=Google.Protobuf.WellKnownTypes.Timestamp.FromDateTime(now.UtcDateTime)};
            foreach(var pair in fields)
            {
                var value=(Dictionary<string,object>)pair.Value;
                if(value.ContainsKey("stringValue")) grpc.Fields.Add(pair.Key,new Google.Cloud.Firestore.V1.Value{StringValue=Convert.ToString(value["stringValue"])});
                else if(value.ContainsKey("integerValue")) grpc.Fields.Add(pair.Key,new Google.Cloud.Firestore.V1.Value{IntegerValue=Convert.ToInt64(value["integerValue"],CultureInfo.InvariantCulture)});
                else grpc.Fields.Add(pair.Key,new Google.Cloud.Firestore.V1.Value{TimestampValue=Google.Protobuf.WellKnownTypes.Timestamp.FromDateTime(now.UtcDateTime)});
            }
            Func<PendingDocument,bool> lite = p => p!=null && p.Work!=null && p.Work.IsAgentLite &&
                p.Work.RequestId==id && p.Work.Suffix=="12345" && p.Work.PickerUid=="test-uid" &&
                p.Work.PickerUserId=="test-user" && p.Work.LiteSenderInstance==instance &&
                p.Work.RateIdentity=="lite:test-uid" && p.Work.PickerSessionGeneration==0 &&
                p.Work.PickerContractorName=="Agent Lite" && p.Work.RecoveryProtocol==1;
            if(!lite(transport.ParsePendingDocument(rest)) || !lite(transport.ParsePendingDocument(grpc))) return false;
            Action<string,string> set = (key,value) => {
                fields[key]=StringField(value);
                grpc.Fields[key]=new Google.Cloud.Firestore.V1.Value{StringValue=value};
            };
            Func<bool> rejected = () => transport.ParsePendingDocument(rest)==null && transport.ParsePendingDocument(grpc)==null;
            set("sender_agent_instance_id","not-a-lite-instance");if(!rejected())return false;set("sender_agent_instance_id",instance);
            set("suffix","bad");if(!rejected())return false;set("suffix","12345");
            set("status","ACK");if(!rejected())return false;set("status","PENDING");
            set("source","UNKNOWN");if(!rejected())return false;
            set("source","ANDROID_CONFIRM_V1");if(!rejected())return false; // Lite sender fields alone are never PDA.
            set("picker_uid","test-uid");set("picker_user_id","test-user");set("picker_employee_code","pda-code");set("picker_display_name","pda-name");
            fields["picker_session_generation"]=IntField(42);grpc.Fields["picker_session_generation"]=new Google.Cloud.Firestore.V1.Value{IntegerValue=42};
            Func<PendingDocument,bool> pda = p => p!=null && p.Work!=null && !p.Work.IsAgentLite &&
                p.Work.RateIdentity=="test-uid" && p.Work.PickerSessionGeneration==42 && p.Work.PickerEmployeeCode=="pda-code";
            return pda(transport.ParsePendingDocument(rest)) && pda(transport.ParsePendingDocument(grpc));
        }

        private PendingDocument ParsePendingDocument(Google.Cloud.Firestore.V1.Document doc)
        {
            if (doc == null || string.IsNullOrWhiteSpace(doc.Name)) return null;
            var jobId = Last(doc.Name);
            var fields = (IDictionary<string, Google.Cloud.Firestore.V1.Value>)doc.Fields;
            if (string.IsNullOrWhiteSpace(jobId) ||
                !string.Equals(GrpcString(fields, "status"), "PENDING", StringComparison.Ordinal))
                return null;

            var source = GrpcString(fields, "source");
            var requestId = GrpcString(fields, "request_id");
            var createdAtMs = GrpcTimestampMs(fields, "created_at");
            if (!string.Equals(requestId, jobId, StringComparison.Ordinal) || createdAtMs <= 0) return null;
            var updateTime = doc.UpdateTime == null
                ? ""
                : doc.UpdateTime.ToDateTime().ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);

            if (string.Equals(source, "ANDROID_PRESENCE_V1", StringComparison.Ordinal))
            {
                if (!string.Equals(jobId, "picker_presence_current", StringComparison.Ordinal) ||
                    GrpcLong(fields, "schema_version") != 4)
                    return null;
                return new PendingDocument
                {
                    Name = doc.Name,
                    UpdateTime = updateTime,
                    Source = source,
                    PresenceSnapshot = ParseGrpcPresenceSnapshot(fields),
                    PresenceReason = GrpcString(fields, "reason"),
                    PresenceRemovedSessionsJson = GrpcString(fields, "removed_sessions_json")
                };
            }

            var isLite = string.Equals(source, "AGENT_LITE_CONFIRM_V1", StringComparison.Ordinal);
            if (!isLite && !string.Equals(source, "ANDROID_CONFIRM_V1", StringComparison.Ordinal)) return null;
            var suffix = GrpcString(fields, "suffix");
            var pickerUid = GrpcString(fields, isLite ? "sender_uid" : "picker_uid");
            var pickerUserId = GrpcString(fields, isLite ? "sender_user_id" : "picker_user_id");
            var liteInstance = isLite ? GrpcString(fields, "sender_agent_instance_id") : "";
            if (isLite && (!ValidLiteIdentity(jobId, liteInstance) || GrpcLong(fields, "recovery_protocol") != 1)) return null;
            if (!ValidSuffix(suffix) || string.IsNullOrWhiteSpace(pickerUid) || string.IsNullOrWhiteSpace(pickerUserId))
                return null;

            return new PendingDocument
            {
                Name = doc.Name,
                UpdateTime = updateTime,
                Source = source,
                Work = new FirestoreConfirmationWorkItem
                {
                    RequestId = jobId,
                    Suffix = suffix,
                    PickerUid = pickerUid,
                    PickerUserId = pickerUserId,
                    LiteSenderInstance = liteInstance,
                    PickerEmployeeCode = GrpcString(fields, isLite ? "sender_employee_code" : "picker_employee_code"),
                    PickerDisplayName = GrpcString(fields, isLite ? "sender_display_name" : "picker_display_name"),
                    PickerContractorName = isLite ? "Agent Lite" : null,
                    PickerSessionGeneration = isLite ? 0 : GrpcLong(fields, "picker_session_generation"),
                    ClientSentAtMs = GrpcLong(fields, "client_sent_at_ms"),
                RecoveryProtocol = GrpcLong(fields, "recovery_protocol"),
                    CreatedAtMs = createdAtMs
                }
            };
        }

        private static List<PickerPresenceView> ParseGrpcPresenceSnapshot(
            IDictionary<string, Google.Cloud.Firestore.V1.Value> fields)
        {
            var result = new List<PickerPresenceView>();
            Google.Cloud.Firestore.V1.Value pickers;
            if (fields == null || !fields.TryGetValue("pickers", out pickers) ||
                pickers == null || pickers.ArrayValue == null)
                return result;

            foreach (var raw in pickers.ArrayValue.Values)
            {
                if (raw == null || raw.MapValue == null) continue;
                var item = (IDictionary<string, Google.Cloud.Firestore.V1.Value>)raw.MapValue.Fields;
                var userId = GrpcString(item, "user_id");
                if (string.IsNullOrWhiteSpace(userId)) continue;
                result.Add(new PickerPresenceView
                {
                    UserId = userId,
                    FirebaseUid = GrpcString(item, "firebase_uid"),
                    SessionGeneration = GrpcLong(item, "session_generation"),
                    Source = string.Equals(GrpcString(item, "source"), "PICKLIST", StringComparison.Ordinal) ? "PICKLIST" : "LOGIN",
                    EmployeeCode = GrpcString(item, "employee_code"),
                    DisplayName = GrpcString(item, "display_name"),
                    ContractorName = GrpcString(item, "contractor_name"),
                    DeviceId = GrpcString(item, "device_id"),
                    LoginAt = GrpcString(item, "login_at"),
                    DeviceSeenAt = GrpcString(item, "device_seen_at"),
                    Status = "PDA_READY"
                });
                if (result.Count >= 2000) break;
            }
            return result;
        }

        private static string GrpcString(
            IDictionary<string, Google.Cloud.Firestore.V1.Value> fields,
            string key)
        {
            Google.Cloud.Firestore.V1.Value value;
            return fields != null && fields.TryGetValue(key, out value) && value != null
                ? (value.StringValue ?? "")
                : "";
        }

        private static long GrpcLong(
            IDictionary<string, Google.Cloud.Firestore.V1.Value> fields,
            string key)
        {
            Google.Cloud.Firestore.V1.Value value;
            return fields != null && fields.TryGetValue(key, out value) && value != null
                ? value.IntegerValue
                : 0L;
        }

        private static long GrpcTimestampMs(
            IDictionary<string, Google.Cloud.Firestore.V1.Value> fields,
            string key)
        {
            Google.Cloud.Firestore.V1.Value value;
            if (fields == null || !fields.TryGetValue(key, out value) || value == null || value.TimestampValue == null)
                return 0L;
            return new DateTimeOffset(value.TimestampValue.ToDateTime().ToUniversalTime()).ToUnixTimeMilliseconds();
        }

        private PendingDocument ParsePendingDocument(Dictionary<string, object> doc)
        {
            if (doc == null) return null;
            var name = Get(doc, "name");
            var jobId = Last(name);
            object fieldsObj;
            var fields = doc.TryGetValue("fields", out fieldsObj)
                ? fieldsObj as Dictionary<string, object>
                : null;
            if (fields == null || string.IsNullOrWhiteSpace(jobId)) return null;
            if (FieldString(fields, "status") != "PENDING") return null;

            var source = FieldString(fields, "source");
            var requestId = FieldString(fields, "request_id");
            var createdAtMs = FieldTimestampMs(fields, "created_at");
            if (requestId != jobId || createdAtMs <= 0) return null;

            if (string.Equals(source, "ANDROID_PRESENCE_V1", StringComparison.Ordinal))
            {
                if (!string.Equals(jobId, "picker_presence_current", StringComparison.Ordinal) ||
                    FieldLong(fields, "schema_version") != 4)
                    return null;
                return new PendingDocument
                {
                    Name = name,
                    UpdateTime = Get(doc, "updateTime"),
                    Source = source,
                    PresenceSnapshot = ParsePresenceSnapshot(fields),
                    PresenceReason = FieldString(fields, "reason"),
                    PresenceRemovedSessionsJson = FieldString(fields, "removed_sessions_json")
                };
            }

            var isLite = string.Equals(source, "AGENT_LITE_CONFIRM_V1", StringComparison.Ordinal);
            if (!isLite && !string.Equals(source, "ANDROID_CONFIRM_V1", StringComparison.Ordinal)) return null;
            var suffix = FieldString(fields, "suffix");
            var pickerUid = FieldString(fields, isLite ? "sender_uid" : "picker_uid");
            var pickerUserId = FieldString(fields, isLite ? "sender_user_id" : "picker_user_id");
            var liteInstance = isLite ? FieldString(fields, "sender_agent_instance_id") : "";
            if (isLite && (!ValidLiteIdentity(jobId, liteInstance) || FieldLong(fields, "recovery_protocol") != 1)) return null;
            if (!ValidSuffix(suffix) ||
                string.IsNullOrWhiteSpace(pickerUid) || string.IsNullOrWhiteSpace(pickerUserId))
                return null;

            return new PendingDocument
            {
                Name = name,
                UpdateTime = Get(doc, "updateTime"),
                Source = source,
                Work = new FirestoreConfirmationWorkItem
                {
                    RequestId = jobId,
                    Suffix = suffix,
                    PickerUid = pickerUid,
                    PickerUserId = pickerUserId,
                    LiteSenderInstance = liteInstance,
                    PickerEmployeeCode = FieldString(fields, isLite ? "sender_employee_code" : "picker_employee_code"),
                    PickerDisplayName = FieldString(fields, isLite ? "sender_display_name" : "picker_display_name"),
                    PickerContractorName = isLite ? "Agent Lite" : null,
                    PickerSessionGeneration = isLite ? 0 : FieldLong(fields, "picker_session_generation"),
                    ClientSentAtMs = FieldLong(fields, "client_sent_at_ms"),
                RecoveryProtocol = FieldLong(fields, "recovery_protocol"),
                    CreatedAtMs = createdAtMs
                }
            };
        }

        private static List<PickerPresenceView> ParsePresenceSnapshot(Dictionary<string, object> fields)
        {
            var result = new List<PickerPresenceView>();
            var pickersField = FieldMap(fields, "pickers");
            var array = pickersField == null ? null : MapValue(pickersField, "arrayValue");
            object valuesObj;
            var values = array != null && array.TryGetValue("values", out valuesObj)
                ? valuesObj as IEnumerable
                : null;
            if (values == null) return result;

            foreach (var raw in values)
            {
                var value = raw as Dictionary<string, object>;
                var mapValue = value == null ? null : MapValue(value, "mapValue");
                var item = mapValue == null ? null : MapValue(mapValue, "fields");
                if (item == null) continue;
                var userId = FieldString(item, "user_id");
                if (string.IsNullOrWhiteSpace(userId)) continue;
                result.Add(new PickerPresenceView
                {
                    UserId = userId,
                    FirebaseUid = FieldString(item, "firebase_uid"),
                    SessionGeneration = FieldLong(item, "session_generation"),
                    Source = string.Equals(FieldString(item, "source"), "PICKLIST", StringComparison.Ordinal) ? "PICKLIST" : "LOGIN",
                    EmployeeCode = FieldString(item, "employee_code"),
                    DisplayName = FieldString(item, "display_name"),
                    ContractorName = FieldString(item, "contractor_name"),
                    DeviceId = FieldString(item, "device_id"),
                    LoginAt = FieldString(item, "login_at"),
                    DeviceSeenAt = FieldString(item, "device_seen_at"),
                    Status = "PDA_READY"
                });
                if (result.Count >= 2000) break;
            }
            return result;
        }

        private static Dictionary<string, object> FieldMap(Dictionary<string, object> fields, string key)
        {
            object raw;
            return fields != null && fields.TryGetValue(key, out raw)
                ? raw as Dictionary<string, object>
                : null;
        }

        private static Dictionary<string, object> MapValue(Dictionary<string, object> map, string key)
        {
            object raw;
            return map != null && map.TryGetValue(key, out raw)
                ? raw as Dictionary<string, object>
                : null;
        }

        private void LogPollTelemetry(string mode, int pendingCount, int rowCount)
        {
            var now = NowMs();
            if (pendingCount <= 0 && now - _lastPollTelemetryMs < 30000) return;
            _lastPollTelemetryMs = now;
            _log("FIRESTORE CONFIRM poll=PASS mode=" + Safe(mode) +
                 " rows=" + Math.Max(0, rowCount) +
                 " pending=" + Math.Max(0, pendingCount) +
                 " role=" + (_coordinator == null ? "UNKNOWN" : _coordinator.RoleName));
        }

        private string SendSafeRead(string method, string url, string token, string body, string component = "CONFIRM_QUERY")
        {
            // D130: a dead Firestore route must not block the PRIMARY loop for 3 x 12s.
            // Two 4s safe-read attempts keep recovery bounded inside the PDA wait window.
            return FirestoreHttpTransport.SendJson(
                method,
                url,
                token,
                body,
                "Agent-Auto-Confirm-Pick-Pack/D130",
                4000,
                true,
                _log,
                component,
                2);
        }

        private void RecordPresenceAckDiagnostic(bool superseded)
        {
            if (superseded)
                Interlocked.Increment(ref _presenceAckSupersededCount);
            else
                Interlocked.Increment(ref _presenceAckStandbySkipCount);

            var now = NowMs();
            var last = Interlocked.Read(ref _lastPresenceAckDiagnosticMs);
            if (last > 0 && now - last < PresenceAckDiagnosticIntervalMs) return;
            if (Interlocked.CompareExchange(ref _lastPresenceAckDiagnosticMs, now, last) != last) return;

            var supersededTotal = Interlocked.Read(ref _presenceAckSupersededCount);
            var standbyTotal = Interlocked.Read(ref _presenceAckStandbySkipCount);
            var previousSuperseded = Interlocked.Exchange(ref _presenceAckDiagReportedSuperseded, supersededTotal);
            var previousStandby = Interlocked.Exchange(ref _presenceAckDiagReportedStandby, standbyTotal);
            var supersededDelta = Math.Max(0L, supersededTotal - previousSuperseded);
            var standbyDelta = Math.Max(0L, standbyTotal - previousStandby);
            if (supersededDelta == 0 && standbyDelta == 0) return;

            _log("D165_DIAG PRESENCE_ACK_CONTROL expected_contention=AGGREGATED" +
                 " superseded=" + supersededDelta.ToString(CultureInfo.InvariantCulture) +
                 " standby_skipped=" + standbyDelta.ToString(CultureInfo.InvariantCulture) +
                 " writer=PRIMARY_ONLY provider_retry=false transport_health_impact=NONE");
        }

        private bool TryAckControl(
            AgentSession session,
            string name,
            string updateTime,
            string jobId,
            FirestoreConfirmationOutcome outcome)
        {
            var fields = new Dictionary<string, object>
            {
                { "status", StringField("ACK") },
                { "agent_id", StringField(Environment.MachineName) },
                { "agent_instance_id", StringField(_instanceId) },
                { "agent_admin_user_id", StringField(session.AppUserId ?? "") },
                { "agent_login_name", StringField(
                    !string.IsNullOrWhiteSpace(session.LoginName) ? session.LoginName : (session.AppUserId ?? "")) },
                { "agent_ack_at_ms", IntField(NowMs()) },
                { "lookup_status", StringField(outcome == null ? "PRESENCE_APPLIED" : (outcome.Result ?? "PRESENCE_APPLIED")) },
                { "lookup_matches", IntField(outcome == null ? 0 : Math.Max(0, outcome.Matches)) },
                { "lookup_route", StringField(outcome == null ? "PRESENCE_SNAPSHOT" : (outcome.Route ?? "PRESENCE_SNAPSHOT")) },
                { "cache_mode", StringField(outcome == null ? "EVENT_DRIVEN" : (outcome.CacheMode ?? "EVENT_DRIVEN")) }
            };
            var suffix = BuildMask(fields.Keys);
            if (!string.IsNullOrWhiteSpace(updateTime))
                suffix += "&currentDocument.updateTime=" + Uri.EscapeDataString(updateTime);

            try
            {
                Send("PATCH", DocumentUrl(name) + suffix, session.IdToken,
                    Serialize(new Dictionary<string, object> { { "fields", fields } }),
                    false, "PRESENCE_ACK_CONTROL");
                _log("FIRESTORE PRESENCE ACK PASS request=" + Short(jobId) +
                     " count=" + (outcome == null ? 0 : Math.Max(0, outcome.Matches)) +
                     " durable_business_counter=false");
                return true;
            }
            catch (WebException ex)
            {
                var response = ex.Response as HttpWebResponse;
                var status = response == null ? 0 : (int)response.StatusCode;
                var canonical = FirestoreHttpTransport.CanonicalErrorStatus(ex);
                var hasUpdatePrecondition = !string.IsNullOrWhiteSpace(updateTime);
                var superseded =
                    status == 400 &&
                    hasUpdatePrecondition &&
                    string.Equals(canonical, "FAILED_PRECONDITION", StringComparison.OrdinalIgnoreCase);
                if (superseded)
                {
                    // D165: CAS remains the safety fence, but a legitimate stale
                    // snapshot is expected convergence noise. Aggregate it locally
                    // instead of emitting one archive-worthy diagnostic per race.
                    RecordPresenceAckDiagnostic(true);
                    try { if (response != null) response.Dispose(); } catch { }
                    return true;
                }

                _log("D160_DIAG FIRESTORE_CONTROL component=PRESENCE_ACK_CONTROL result=FAIL" +
                     " http=" + status +
                     " canonical=" + Safe(canonical) +
                     " web_exception=" + ex.Status +
                     " update_precondition=" + (hasUpdatePrecondition ? "1" : "0") +
                     " presence_count=" + (outcome == null ? 0 : Math.Max(0, outcome.Matches)));
                if ((status == 409 || status == 412) && AckAlreadyVisible(session, name, jobId))
                {
                    try { if (response != null) response.Dispose(); } catch { }
                    return true;
                }

                // D161 v112: preserve the original WebException response for the outer
                // diagnostic path. Disposing before rethrow masked Firestore 403 as an
                // ObjectDisposedException and hid the real ACK failure.
                throw;
            }
        }

        private bool TryAck(
            AgentSession session,
            string name,
            string updateTime,
            string jobId,
            FirestoreConfirmationOutcome outcome)
        {
            var ackStartedMs = NowMs();
            var rate = outcome.Rate ?? new PickerRateDecision();
            var retireAtMs = outcome.RetireAtMs > 0 ? outcome.RetireAtMs : NowMs();
            var terminalAtMs = NowMs();
            var terminalDurationMs = Math.Max(0L, terminalAtMs - Math.Max(0L, FindClientSentAt(jobId)));
            var businessDay = FindBusinessDay(jobId);
            var terminalConfirmed =
                string.Equals(outcome.Result, "CONFIRMED", StringComparison.Ordinal) ||
                string.Equals(outcome.Result, "ALREADY_CONFIRMED", StringComparison.Ordinal);
            var currentWork = CurrentBatchWork(jobId);

            var fields = new Dictionary<string, object>
            {
                { "status", StringField("ACK") },
                { "agent_id", StringField(Environment.MachineName) },
                { "agent_instance_id", StringField(_instanceId) },
                { "agent_admin_user_id", StringField(session.AppUserId ?? "") },
                { "agent_login_name", StringField(
                    !string.IsNullOrWhiteSpace(session.LoginName) ? session.LoginName : (session.AppUserId ?? "")) },
                { "agent_network", StringField(_networkProvider()) },
                { "agent_received_at_ms", IntField(terminalAtMs) },
                { "agent_ack_at_ms", IntField(terminalAtMs) },
                { "lookup_status", StringField(outcome.Result ?? "CONFIRM_ERROR") },
                { "lookup_matches", IntField(Math.Max(0, outcome.Matches)) },
                { "candidate_picklists", StringArrayField(outcome.Candidates) },
                { "resolved_picklist_code", StringField(outcome.ResolvedPickListCode ?? "") },
                { "picker_contractor_name", StringField(
                    !string.IsNullOrWhiteSpace(outcome.PickerContractorName)
                        ? outcome.PickerContractorName
                        : (currentWork == null ? "" : (currentWork.PickerContractorName ?? ""))) },
                { "lookup_ms", IntField(Math.Max(0L, outcome.OperationMs)) },
                { "lookup_route", StringField(outcome.Route ?? "NONE") },
                { "lookup_http", IntField(Math.Max(0, outcome.Http)) },
                { "cache_mode", StringField(outcome.CacheMode ?? "NONE") },
                { "rate_strikes", IntField(Math.Max(0, rate.StrikeCount)) },
                { "lock_level", IntField(Math.Max(0, rate.LockLevel)) },
                { "locked_until_ms", IntField(Math.Max(0L, rate.LockedUntilMs)) },
                { "guard_id", StringField(outcome.GuardId ?? "") },
                { "retire_at_ms", IntField(retireAtMs) },
                { "business_day", StringField(businessDay) },
                { "terminal_at_ms", IntField(terminalAtMs) },
                { "terminal_duration_ms", IntField(terminalDurationMs) }
            };

            var jobWrite = new Dictionary<string, object>
            {
                { "update", new Dictionary<string, object>
                    {
                        { "name", name },
                        { "fields", fields }
                    }
                },
                { "updateMask", new Dictionary<string, object> { { "fieldPaths", new List<string>(fields.Keys).ToArray() } } }
            };
            if (!string.IsNullOrWhiteSpace(updateTime))
                jobWrite["currentDocument"] = new Dictionary<string, object> { { "updateTime", updateTime } };

            // D157: the terminal PDA ACK is the latency-critical durable write.
            // Daily counters are rebuilt from Firestore ACK truth by a bounded
            // aggregate checkpoint, so this commit contains the job write only.
            var body = Serialize(new Dictionary<string, object>
            {
                { "writes", new object[] { jobWrite } }
            });
            var commitUrl =
                "https://firestore.googleapis.com/v1/projects/" + AgentConfig.FirebaseProjectId +
                "/databases/(default)/documents:commit";

            var attemptSession = session;
            for (var attempt = 1; attempt <= 3; attempt++)
            {
                try
                {
                    Send("POST", commitUrl, attemptSession.IdToken, body, false, "CONFIRM_ACK_DURABLE_COMMIT");
                    _audit("AGENT_RESPONSE request=" + Short(jobId) +
                        " result=" + Safe(outcome.Result) +
                        " business_day=" + businessDay +
                        " cache=" + Safe(outcome.CacheMode) +
                        " http=" + outcome.Http +
                        " strikes=" + rate.StrikeCount +
                        " lock_level=" + rate.LockLevel +
                        " instance=" + Short(_instanceId));
                    _log("FIRESTORE ACK PASS request=" + Short(jobId) +
                         " result=" + Safe(outcome.Result) +
                         " summary_checkpoint=queued attempt=" + attempt +
                         " ack_ms=" + Math.Max(0L, NowMs() - ackStartedMs));
                    return true;
                }
                catch (WebException ex)
                {
                    var response = ex.Response as HttpWebResponse;
                    var status = response == null ? 0 : (int)response.StatusCode;

                    if (status == 401 || status == 403)
                    {
                        try
                        {
                            _ensureFreshToken();
                            attemptSession = _sessionProvider();
                        }
                        catch { }
                    }

                    if (AckAlreadyVisible(attemptSession, name, jobId))
                    {
                        _audit("AGENT_RESPONSE_RECOVERED request=" + Short(jobId) +
                            " result=" + Safe(outcome.Result) +
                            " instance=" + Short(_instanceId));
                        _log("FIRESTORE ACK RECOVERED request=" + Short(jobId) +
                             " after_status=" + status +
                             " durable_commit_uncertain=true");
                        try { if (response != null) response.Dispose(); } catch { }
                        return true;
                    }

                    if (status == 409 || status == 412)
                    {
                        _log("FIRESTORE ACK conditional-lost request=" + Short(jobId) +
                             " status=" + status);
                        try { if (response != null) response.Dispose(); } catch { }
                        return false;
                    }

                    var retryable = status == 0 || status == 401 || status == 403 ||
                                    status == 408 || status == 429 || status >= 500;
                    if (!retryable || attempt >= 3) throw;
                    try { if (response != null) response.Dispose(); } catch { }
                    Thread.Sleep(150 * attempt);
                }
                catch
                {
                    if (AckAlreadyVisible(attemptSession, name, jobId))
                    {
                        _log("FIRESTORE ACK RECOVERED request=" + Short(jobId) +
                             " after_exception=true durable_commit_uncertain=true");
                        return true;
                    }
                    if (attempt >= 3) throw;
                    Thread.Sleep(150 * attempt);
                }
            }
            return false;
        }

        private void MarkD157SummaryDirty(string businessDay)
        {
            lock (_summaryCheckpointGate)
            {
                if (!string.IsNullOrWhiteSpace(businessDay)) _summaryDirtyDays.Add(businessDay);
                _summaryDirtyAckCount++;
                _summaryDirtyVersion++;
            }
        }

        private void QueueD157SummaryCheckpointIfDue()
        {
            var coordinator = _coordinator;
            if (coordinator == null || !coordinator.IsLeader) return;

            var now = NowMs();
            string generation;
            bool due;
            lock (_summaryCheckpointGate)
            {
                generation = _summaryCheckpointGeneration ?? "";
                var retryReady = _lastSummaryCheckpointAttemptMs == 0 ||
                                 now - _lastSummaryCheckpointAttemptMs >= SummaryCheckpointRetryMs;
                due = retryReady &&
                      (
                          _summaryRecoveryRequired ||
                          _summaryDirtyAckCount >= SummaryCheckpointAckThreshold ||
                          (_summaryDirtyAckCount > 0 &&
                           (_lastSummaryCheckpointMs == 0 ||
                            now - _lastSummaryCheckpointMs >= SummaryCheckpointIntervalMs))
                      );
                if (due) _lastSummaryCheckpointAttemptMs = now;
            }
            if (!due || string.IsNullOrWhiteSpace(generation)) return;
            if (Interlocked.CompareExchange(ref _summaryCheckpointRunning, 1L, 0L) != 0L) return;

            Task.Run(() =>
            {
                try
                {
                    _ensureFreshToken();
                    var session = _sessionProvider();
                    long capturedVersion;
                    List<string> days;
                    lock (_summaryCheckpointGate)
                    {
                        capturedVersion = _summaryDirtyVersion;
                        days = _summaryDirtyDays.ToList();
                        if (_summaryRecoveryRequired)
                        {
                            var current = FirestoreFleetMetricsClient.BusinessDayKey(DateTimeOffset.UtcNow);
                            var previous = FirestoreFleetMetricsClient.BusinessDayKey(DateTimeOffset.UtcNow.AddDays(-1));
                            if (!days.Contains(current)) days.Add(current);
                            if (!days.Contains(previous)) days.Add(previous);
                        }
                    }

                    if (_coordinator == null ||
                        !_coordinator.IsLeader ||
                        !string.Equals(_coordinator.Generation, generation, StringComparison.Ordinal) ||
                        !_coordinator.VerifyPrimaryBeforeMutation(session))
                    {
                        _log("D157 SUMMARY checkpoint=DEFER reason=PRIMARY_FENCE_CHANGED");
                        return;
                    }

                    foreach (var day in days.Where(value => !string.IsNullOrWhiteSpace(value)).Distinct().ToList())
                        RefreshD157DailySummaryAbsolute(session, day, generation);

                    lock (_summaryCheckpointGate)
                    {
                        _lastSummaryCheckpointMs = NowMs();
                        _summaryRecoveryRequired = false;
                        if (_summaryDirtyVersion == capturedVersion)
                        {
                            _summaryDirtyDays.Clear();
                            _summaryDirtyAckCount = 0;
                        }
                    }
                }
                catch (Exception ex)
                {
                    _log("D157 SUMMARY checkpoint=DEFER type=" + ex.GetType().Name +
                         " detail=" + AgentDiagnostics.Sanitize(ex.Message));
                }
                finally
                {
                    Interlocked.Exchange(ref _summaryCheckpointRunning, 0L);
                }
            });
        }

        private void RefreshD157DailySummaryAbsolute(AgentSession session, string businessDay, string generation)
        {
            var total = RunD157AckCount(session, businessDay, false);
            var confirmed = RunD157AckCount(session, businessDay, true);
            confirmed = Math.Min(total, Math.Max(0L, confirmed));
            var error = Math.Max(0L, total - confirmed);
            var now = NowMs();

            if (_coordinator == null ||
                !_coordinator.IsLeader ||
                !string.Equals(_coordinator.Generation, generation, StringComparison.Ordinal))
                throw new InvalidOperationException("PRIMARY changed during D157 summary aggregation.");

            var fields = new Dictionary<string, object>
            {
                { "schema_version", IntField(2) },
                { "business_day", StringField(businessDay) },
                { "owner_agent_id", StringField(_instanceId) },
                { "updated_at_ms", IntField(now) },
                { "received_total", IntField(total) },
                { "confirmed_total", IntField(confirmed) },
                { "error_total", IntField(error) },
                { "checkpoint_mode", StringField("D157_AGGREGATE_ABSOLUTE") },
                { "checkpoint_generation", StringField(generation ?? "") }
            };
            var url = AgentConfig.FirestoreCoordinationBaseUrl + "/daily_" +
                      Uri.EscapeDataString(businessDay) + BuildMask(fields.Keys);
            Send(
                "PATCH",
                url,
                session.IdToken,
                Serialize(new Dictionary<string, object> { { "fields", fields } }),
                false,
                "D157_DAILY_SUMMARY_CHECKPOINT");
            _log("D157 SUMMARY checkpoint=PASS day=" + Safe(businessDay) +
                 " received=" + total +
                 " confirmed=" + confirmed +
                 " error=" + error +
                 " writes=1");
        }

        private long RunD157AckCount(AgentSession session, string businessDay, bool confirmedOnly)
        {
            var filters = new List<object>
            {
                new Dictionary<string, object>
                {
                    { "fieldFilter", new Dictionary<string, object>
                        {
                            { "field", new Dictionary<string, object> { { "fieldPath", "status" } } },
                            { "op", "EQUAL" },
                            { "value", StringField("ACK") }
                        }
                    }
                },
                new Dictionary<string, object>
                {
                    { "fieldFilter", new Dictionary<string, object>
                        {
                            { "field", new Dictionary<string, object> { { "fieldPath", "business_day" } } },
                            { "op", "EQUAL" },
                            { "value", StringField(businessDay) }
                        }
                    }
                }
            };
            if (confirmedOnly)
            {
                filters.Add(new Dictionary<string, object>
                {
                    { "fieldFilter", new Dictionary<string, object>
                        {
                            { "field", new Dictionary<string, object> { { "fieldPath", "lookup_status" } } },
                            { "op", "IN" },
                            { "value", new Dictionary<string, object>
                                {
                                    { "arrayValue", new Dictionary<string, object>
                                        {
                                            { "values", new object[]
                                                {
                                                    StringField("CONFIRMED"),
                                                    StringField("ALREADY_CONFIRMED")
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                });
            }

            var query = new Dictionary<string, object>
            {
                { "structuredAggregationQuery", new Dictionary<string, object>
                    {
                        { "structuredQuery", new Dictionary<string, object>
                            {
                                { "from", new object[]
                                    {
                                        new Dictionary<string, object> { { "collectionId", "relay_poc_jobs" } }
                                    }
                                },
                                { "where", new Dictionary<string, object>
                                    {
                                        { "compositeFilter", new Dictionary<string, object>
                                            {
                                                { "op", "AND" },
                                                { "filters", filters.ToArray() }
                                            }
                                        }
                                    }
                                }
                            }
                        },
                        { "aggregations", new object[]
                            {
                                new Dictionary<string, object>
                                {
                                    { "alias", "count" },
                                    { "count", new Dictionary<string, object>() }
                                }
                            }
                        }
                    }
                }
            };

            var url = AgentConfig.FirestoreDocumentsBaseUrl + ":runAggregationQuery";
            var raw = SendSafeRead(
                "POST",
                url,
                session.IdToken,
                Serialize(query),
                "D157_SUMMARY_AGGREGATION");
            var rows = new JavaScriptSerializer { MaxJsonLength = 1024 * 1024 }
                .DeserializeObject(raw) as IEnumerable;
            if (rows == null) throw new InvalidOperationException("D157 aggregation response is not an array.");

            long count = 0L;
            foreach (var rowObj in rows)
            {
                var row = rowObj as Dictionary<string, object>;
                var result = GetMap(row, "result");
                var aggregateFields = GetMap(result, "aggregateFields");
                var countField = GetMap(aggregateFields, "count");
                long parsed;
                if (countField != null &&
                    long.TryParse(Get(countField, "integerValue"), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed))
                    count = Math.Max(count, parsed);
            }
            return Math.Max(0L, count);
        }

        private static Dictionary<string, object> GetMap(Dictionary<string, object> map, string key)
        {
            if (map == null) return null;
            object raw;
            return map.TryGetValue(key, out raw) ? raw as Dictionary<string, object> : null;
        }

        private long FindClientSentAt(string jobId)
        {
            lock (_currentBatchGate)
            {
                FirestoreConfirmationWorkItem item;
                return _currentBatchWorks.TryGetValue(jobId ?? "", out item) && item != null
                    ? item.ClientSentAtMs
                    : NowMs();
            }
        }

        private string FindBusinessDay(string jobId)
        {
            long createdAt;
            lock (_currentBatchGate)
            {
                FirestoreConfirmationWorkItem item;
                createdAt = _currentBatchWorks.TryGetValue(jobId ?? "", out item) && item != null
                    ? item.CreatedAtMs
                    : NowMs();
            }
            var hcm = DateTimeOffset.FromUnixTimeMilliseconds(Math.Max(0L, createdAt))
                .ToOffset(TimeSpan.FromHours(7))
                .AddHours(-5);
            return hcm.ToString("yyyyMMdd", CultureInfo.InvariantCulture);
        }

        private bool AckAlreadyVisible(AgentSession session, string name, string jobId)
        {
            if (session == null || string.IsNullOrWhiteSpace(session.IdToken)) return false;
            try
            {
                var raw = Send(
                    "GET",
                    DocumentUrl(name),
                    session.IdToken,
                    null,
                    true,
                    "CONFIRM_ACK_VERIFY");
                var doc = _json.DeserializeObject(raw) as Dictionary<string, object>;
                object fieldsObj;
                var fields = doc != null && doc.TryGetValue("fields", out fieldsObj)
                    ? fieldsObj as Dictionary<string, object>
                    : null;
                var visible = string.Equals(FieldString(fields, "status"), "ACK", StringComparison.Ordinal);
                if (visible)
                {
                    _log("FIRESTORE ACK VERIFY PASS request=" + Short(jobId) +
                         " result=" + Safe(FieldString(fields, "lookup_status")));
                }
                return visible;
            }
            catch (Exception ex)
            {
                _log("FIRESTORE ACK VERIFY deferred request=" + Short(jobId) +
                     " " + Describe(ex));
                return false;
            }
        }

        private string Send(
            string method,
            string url,
            string token,
            string body,
            bool retrySafeRead,
            string component)
        {
            return FirestoreHttpTransport.SendJson(
                method,
                url,
                token,
                body,
                "Agent-Auto-Confirm-Pick-Pack/D126",
                12000,
                retrySafeRead,
                _log,
                component);
        }

        private static string DocumentUrl(string name)
        {
            var value = (name ?? "").Trim();
            if (Uri.IsWellFormedUriString(value, UriKind.Absolute)) return value;
            if (!value.StartsWith("projects/", StringComparison.Ordinal))
                throw new InvalidOperationException("Firestore document resource name không hợp lệ.");
            return "https://firestore.googleapis.com/v1/" + value;
        }

        private string Serialize(object value)
        {
            lock (_json) return _json.Serialize(value);
        }

        private string Describe(Exception ex)
        {
            var web = ex as WebException;
            if (web == null) return "type=" + ex.GetType().Name + " detail=" + AgentDiagnostics.Sanitize(ex.Message);
            try { return FirestoreHttpTransport.Describe(web); }
            catch
            {
                return "type=WebException detail=" + AgentDiagnostics.Sanitize(web.Message) +
                       " web_exception=" + web.Status;
            }
        }

        private static Dictionary<string, object> StringField(string value)
        {
            return new Dictionary<string, object> { { "stringValue", value ?? "" } };
        }

        private static Dictionary<string, object> IntField(long value)
        {
            return new Dictionary<string, object> { { "integerValue", value.ToString() } };
        }

        private static string BuildMask(IEnumerable<string> fields)
        {
            var parts = new List<string>();
            foreach (var field in fields ?? new string[0])
            {
                var value = (field ?? "").Trim();
                if (value.Length == 0) continue;
                parts.Add("updateMask.fieldPaths=" + Uri.EscapeDataString(value));
            }
            return parts.Count == 0 ? "" : "?" + string.Join("&", parts.ToArray());
        }

        private static Dictionary<string, object> StringArrayField(IEnumerable<string> values)
        {
            var rows = new List<object>();
            foreach (var raw in values ?? new string[0])
            {
                var value = (raw ?? "").Trim();
                if (value.Length == 0 || rows.Count >= 20) continue;
                rows.Add(StringField(value));
            }
            return new Dictionary<string, object>
            {
                { "arrayValue", new Dictionary<string, object> { { "values", rows.ToArray() } } }
            };
        }

        private static string UserFacingOutcome(FirestoreConfirmationOutcome outcome)
        {
            var status = outcome == null ? "CONFIRM_ERROR" : (outcome.Result ?? "CONFIRM_ERROR");
            switch (status)
            {
                case "CONFIRMED": return "Đã xác nhận PickList thành công";
                case "NOT_FOUND": return "Không tìm thấy PickList khớp đúng các số cuối";
                case "AMBIGUOUS_PICKLIST": return "Tìm thấy nhiều PickList · PDA cần chọn đúng một PickList";
                case "PICKER_LOCKED": return "PDA tạm khóa do nhập sai nhiều lần";
                case "WMS_SESSION_REQUIRED":
                case "SESSION_EXPIRED": return "Web Confirm chưa sẵn sàng";
                case "PROXY_BLOCK":
                case "PROXY_AUTH_REQUIRED":
                case "TRANSPORT_FAIL": return "Kết nối tới hệ thống Supra đang gián đoạn";
                case "FORBIDDEN": return "Hệ thống Supra từ chối quyền xác nhận";
                case "CONFIRM_REJECTED": return "Hệ thống Supra từ chối xác nhận PickList";
                case "CONFIRM_CONFLICT": return "PickList đang có xung đột trạng thái";
                case "CONFIRM_IN_PROGRESS_OR_UNCERTAIN": return "Trạng thái xác nhận chưa chắc chắn · không gửi lại";
                case "REQUEST_EXPIRED": return "Yêu cầu PDA đã quá thời gian xử lý";
                case "RATE_LIMITED": return "Hệ thống đang giới hạn yêu cầu";
                case "SERVER_ERROR": return "Hệ thống Supra đang lỗi máy chủ";
                case "SCHEMA_UNSUPPORTED": return "Không đọc được dữ liệu PickList an toàn";
                case "EXACT_CODE_NOT_RESOLVED": return "Dữ liệu PickList vừa thay đổi · cần tìm lại";
                default: return "Không thể hoàn tất xác nhận · mã " + status;
            }
        }

        private static string FieldString(Dictionary<string, object> fields, string key)
        {
            object raw;
            var value = fields != null && fields.TryGetValue(key, out raw)
                ? raw as Dictionary<string, object>
                : null;
            return value == null ? "" : Get(value, "stringValue");
        }

        private static long FieldLong(Dictionary<string, object> fields, string key)
        {
            object raw;
            var value = fields != null && fields.TryGetValue(key, out raw)
                ? raw as Dictionary<string, object>
                : null;
            long result;
            return value != null && long.TryParse(Get(value, "integerValue"), out result) ? result : 0L;
        }

        private static long FieldTimestampMs(Dictionary<string, object> fields, string key)
        {
            object raw;
            var value = fields != null && fields.TryGetValue(key, out raw)
                ? raw as Dictionary<string, object>
                : null;
            if (value == null) return 0L;
            var text = Get(value, "timestampValue");
            DateTimeOffset parsed;
            return DateTimeOffset.TryParse(text, out parsed) ? parsed.ToUnixTimeMilliseconds() : 0L;
        }

        private static string Get(Dictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) ? Convert.ToString(value) ?? "" : "";
        }

        private static string Last(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return "";
            var parts = value.Split('/');
            return parts[parts.Length - 1];
        }

        private static string Mask(IEnumerable<string> fields)
        {
            var sb = new StringBuilder("?");
            var first = true;
            foreach (var field in fields)
            {
                if (!first) sb.Append("&");
                first = false;
                sb.Append("updateMask.fieldPaths=").Append(Uri.EscapeDataString(field));
            }
            return sb.ToString();
        }

        internal static bool ValidLiteIdentity(string requestId, string instance)
        {
            return System.Text.RegularExpressions.Regex.IsMatch(requestId ?? "", @"\Alite-[0-9]{13}-[0-9a-f]{32}\z") &&
                System.Text.RegularExpressions.Regex.IsMatch(instance ?? "", @"\Alite-[0-9a-f]{32}\z");
        }

        private static bool ValidSuffix(string value)
        {
            if (string.IsNullOrWhiteSpace(value) || value.Length < 3 || value.Length > 20) return false;
            foreach (var ch in value) if (ch < '0' || ch > '9') return false;
            return true;
        }

        private static string Short(string value)
        {
            return string.IsNullOrWhiteSpace(value) ? "" : value.Substring(0, Math.Min(8, value.Length));
        }

        private static string Safe(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return "unknown";
            var sb = new StringBuilder();
            foreach (var ch in value)
            {
                if (char.IsLetterOrDigit(ch) || ch == '.' || ch == '_' || ch == ':' || ch == '@' || ch == '-') sb.Append(ch);
                if (sb.Length >= 96) break;
            }
            return sb.Length == 0 ? "unknown" : sb.ToString();
        }

        private static long NowMs()
        {
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }
    }
}
