using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Reflection;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace SupraInventoryRelayAgent
{
    internal static class Program
    {
        private const string MainInstanceMutexName = @"Local\AgentAutoConfirmPickPack.MainInstance";
        private const string MainInstanceActivateEventName = @"Local\AgentAutoConfirmPickPack.Activate";
        private static int _networkChangeGeneration;

        private static void RefreshDefaultWindowsProxy(string reason)
        {
            try
            {
                var proxy = WebRequest.GetSystemWebProxy();
                if (proxy != null)
                    proxy.Credentials = CredentialCache.DefaultNetworkCredentials;
                WebRequest.DefaultWebProxy = proxy;
                AgentDiagnostics.Write(
                    "SYSTEM proxy-refresh=PASS reason=" + AgentDiagnostics.Sanitize(reason) +
                    " tls=TLS1.2");
            }
            catch (Exception ex)
            {
                AgentDiagnostics.Write(
                    "SYSTEM proxy-refresh=FAIL reason=" + AgentDiagnostics.Sanitize(reason) +
                    " type=" + ex.GetType().Name);
            }
        }

        [STAThread]
        private static void Main(string[] args)
        {
            var watchdogIndex = args == null ? -1 : Array.FindIndex(args, item =>
                string.Equals(item, "--watchdog", StringComparison.OrdinalIgnoreCase));
            if (watchdogIndex >= 0 && args != null && watchdogIndex + 1 < args.Length)
            {
                int parentPid;
                if (int.TryParse(args[watchdogIndex + 1], out parentPid))
                    Environment.ExitCode = AgentRuntimeGuard.RunWatchdog(parentPid);
                else
                    Environment.ExitCode = 2;
                return;
            }

            // E541 uses the existing native executable test dispatch, with
            // no UI, session, network or WMS access.
            if (args != null && Array.Exists(args, item => string.Equals(item, "--e541-lite-transport-self-test", StringComparison.OrdinalIgnoreCase)))
            {
                try { Environment.ExitCode = FirestoreConfirmationTransport.SelfTestLiteTransport() ? 0 : 61; }
                catch { Environment.ExitCode = 62; }
                return;
            }
            AgentDiagnostics.Initialize();

            var d134GrpcNativeSelfTest = args != null && Array.Exists(args, item =>
                string.Equals(item, "--d134-grpc-native-self-test", StringComparison.OrdinalIgnoreCase));
            if (d134GrpcNativeSelfTest)
            {
                try
                {
                    var nativePass = FirestoreAgentSyncListener.SelfTestNative();
                    AgentDiagnostics.Write("D134 GRPC_NATIVE_SELFTEST native=" + (nativePass ? "PASS" : "FAIL"));
                    Environment.ExitCode = nativePass ? 0 : 7;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write(
                        "D134 GRPC_NATIVE_SELFTEST exception type=" + ex.GetType().Name +
                        " message=" + AgentDiagnostics.Sanitize(ex.Message));
                    Environment.ExitCode = 8;
                }
                return;
            }

            // D173-E095: native, network-free Firestore usage test across the
            // Pacific free-tier reset. No Agent UI, WMS or provider session.
            var e095FirestoreShiftSelfTest = args != null && Array.Exists(args, item =>
                string.Equals(item, "--e095-firestore-shift-self-test",
                    StringComparison.OrdinalIgnoreCase));
            if (e095FirestoreShiftSelfTest)
            {
                try
                {
                    var pass = AgentForm.D173E095FirestoreShiftSelfTest();
                    AgentDiagnostics.Write("D173_E095_FIRESTORE_SHIFT_SELFTEST " +
                        (pass ? "PASS" : "FAIL"));
                    Environment.ExitCode = pass ? 0 : 41;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write("D173_E095_FIRESTORE_SHIFT_SELFTEST exception=" +
                        ex.GetType().Name);
                    Environment.ExitCode = 42;
                }
                return;
            }

            var e103ActivitySelfTest = args != null && Array.Exists(args, item =>
                string.Equals(item, "--e103-activity-self-test", StringComparison.OrdinalIgnoreCase));
            if (e103ActivitySelfTest)
            {
                try
                {
                    var pass = AgentForm.D173E103ActivitySelfTest();
                    AgentDiagnostics.Write("D173_E103_ACTIVITY_SELFTEST " + (pass ? "PASS" : "FAIL"));
                    Environment.ExitCode = pass ? 0 : 45;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write("D173_E103_ACTIVITY_SELFTEST exception=" + ex.GetType().Name);
                    Environment.ExitCode = 46;
                }
                return;
            }

            // D173-E100: native, network-free UTC and same-session metadata regression.
            var e100RosterSelfTest = args != null && Array.Exists(args, item =>
                string.Equals(item, "--e100-roster-self-test", StringComparison.OrdinalIgnoreCase));
            if (e100RosterSelfTest)
            {
                try
                {
                    var pass = AgentForm.D173E100RosterSelfTest();
                    AgentDiagnostics.Write("D173_E100_ROSTER_SELFTEST " + (pass ? "PASS" : "FAIL"));
                    Environment.ExitCode = pass ? 0 : 43;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write("D173_E100_ROSTER_SELFTEST exception=" + ex.GetType().Name);
                    Environment.ExitCode = 44;
                }
                return;
            }

            var d140SyncSafetySelfTest = args != null && Array.Exists(args, item =>
                string.Equals(item, "--d140-sync-safety-self-test", StringComparison.OrdinalIgnoreCase));
            if (d140SyncSafetySelfTest)
            {
                try
                {
                    var safetyPass = FirestoreAgentSyncListener.SelfTestSafetyPolicy();
                    AgentDiagnostics.Write("D140 AGENT_SYNC_SAFETY routing_retry_circuit=" + (safetyPass ? "PASS" : "FAIL"));
                    Environment.ExitCode = safetyPass ? 0 : 9;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write(
                        "D140 AGENT_SYNC_SAFETY exception type=" + ex.GetType().Name +
                        " message=" + AgentDiagnostics.Sanitize(ex.Message));
                    Environment.ExitCode = 10;
                }
                return;
            }

            var d102SelfTest = args != null && Array.Exists(args, item =>
                string.Equals(item, "--d102-self-test", StringComparison.OrdinalIgnoreCase));
            if (d102SelfTest)
            {
                try
                {
                    var schedulePass = AgentBusinessSchedule.SelfTestTransitions();
                    AgentDiagnostics.Write("D102 SELFTEST schedule=" + (schedulePass ? "PASS" : "FAIL"));
                    Environment.ExitCode = schedulePass ? 0 : 5;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write(
                        "D102 SELFTEST exception type=" + ex.GetType().Name +
                        " message=" + AgentDiagnostics.Sanitize(ex.Message));
                    Environment.ExitCode = 6;
                }
                return;
            }

            // D167 code-only schedule validation. Does not start the Agent UI,
            // WMS browser, Firebase, or any provider request.
            var d167SkuScheduleTest = args != null && Array.Exists(args, item =>
                string.Equals(item, "--d167-sku-schedule-self-test", StringComparison.OrdinalIgnoreCase));
            if (d167SkuScheduleTest)
            {
                try
                {
                    bool pass = D167SkuSchedule.SelfTest();
                    AgentDiagnostics.Write("D167_SKU_SCHEDULE_SELFTEST " + (pass ? "PASS" : "FAIL"));
                    Environment.ExitCode = pass ? 0 : 16;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write("D167_SKU_SCHEDULE_SELFTEST error=" + ex.GetType().Name);
                    Environment.ExitCode = 17;
                }
                return;
            }

            if (args != null && Array.Exists(args, item =>
                string.Equals(item, "--d173-sku-base-units-self-test", StringComparison.OrdinalIgnoreCase)))
            {
                try { Environment.ExitCode = D167SkuWorkbook.SelfTestBaseUnits() ? 0 : 51; }
                catch { Environment.ExitCode = 52; }
                return;
            }

            // D173 R3 Owner quiet-hour rule. Pure predicate and mid-batch model:
            // no provider request, no WMS/Firebase session, no credentials, no UI.
            if (args != null && Array.Exists(args, item =>
                string.Equals(item, "--r3-quiet-hours-self-test", StringComparison.OrdinalIgnoreCase)))
            {
                try
                {
                    bool pass = AgentLogQuietHours.SelfTest();
                    AgentDiagnostics.Write("D173_R3_QUIET_HOURS_SELFTEST " + (pass ? "PASS" : "FAIL"));
                    Environment.ExitCode = pass ? 0 : 61;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write("D173_R3_QUIET_HOURS_SELFTEST error=" + ex.GetType().Name);
                    Environment.ExitCode = 62;
                }
                return;
            }

            // E125: offline test exercises the actual in-memory CDP event parser,
            // including out-of-order ExtraInfo and a blocked foreign origin.
            // No browser, WMS, credential, provider call, or main Agent UI.
            if (args != null && Array.Exists(args, item =>
                string.Equals(item, "--d167-sku-cdp-replay-self-test", StringComparison.OrdinalIgnoreCase)))
            {
                try
                {
                    var pass = D167SkuDirectExport.SelfTestNetworkEventReplay();
                    AgentDiagnostics.Write("D173_E125_SKU_CDP_REPLAY_SELFTEST " + (pass ? "PASS" : "FAIL"));
                    Environment.ExitCode = pass ? 0 : 18;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write("D173_E125_SKU_CDP_REPLAY_SELFTEST error_type=" + ex.GetType().Name);
                    Environment.ExitCode = 19;
                }
                return;
            }

            var startupSmoke = args != null && Array.Exists(args, item =>
                string.Equals(item, "--startup-smoke", StringComparison.OrdinalIgnoreCase));
            var autoStarted = args != null && Array.Exists(args, item =>
                string.Equals(item, "--autostart", StringComparison.OrdinalIgnoreCase));

            Mutex instanceMutex = null;
            EventWaitHandle activateEvent = null;
            if (!startupSmoke)
            {
                bool createdNew;
                instanceMutex = new Mutex(true, MainInstanceMutexName, out createdNew);
                if (!createdNew)
                {
                    AgentDiagnostics.Write("SINGLE_INSTANCE duplicate-launch blocked; activating existing instance");
                    try
                    {
                        using (var existing = EventWaitHandle.OpenExisting(MainInstanceActivateEventName))
                            existing.Set();
                    }
                    catch (Exception ex)
                    {
                        AgentDiagnostics.Write("SINGLE_INSTANCE activate-existing failed type=" + ex.GetType().Name);
                    }
                    instanceMutex.Dispose();
                    return;
                }
                activateEvent = new EventWaitHandle(false, EventResetMode.AutoReset, MainInstanceActivateEventName);
            }

            try
            {
                ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                ServicePointManager.DnsRefreshTimeout = 15000;
                ServicePointManager.DefaultConnectionLimit = Math.Max(ServicePointManager.DefaultConnectionLimit, 16);
                ServicePointManager.Expect100Continue = false;
                RefreshDefaultWindowsProxy("startup");
                if (!startupSmoke)
                {
                    NetworkChange.NetworkAddressChanged += (s, e) =>
                    {
                        FirestoreHttpTransport.NotifyNetworkChange();
                        D168NetworkRoute.NotifyNetworkChange();
                        FirestoreD157Grpc.NotifyNetworkChange();
                        var generation = Interlocked.Increment(ref _networkChangeGeneration);
                        foreach (var delayMs in new[] { 0, 750, 3000, 8000, 15000 })
                        {
                            var capturedDelay = delayMs;
                            ThreadPool.QueueUserWorkItem(_ =>
                            {
                                Thread.Sleep(capturedDelay);
                                if (generation != Volatile.Read(ref _networkChangeGeneration)) return;
                                RefreshDefaultWindowsProxy("network-change-" + capturedDelay + "ms");
                            });
                        }
                    };
                }

                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
                AppDomain.CurrentDomain.UnhandledException += (s, e) =>
                {
                    var ex = e.ExceptionObject as Exception;
                    AgentDiagnostics.Write(
                        "FATAL appdomain type=" + (ex == null ? "UNKNOWN" : ex.GetType().Name) +
                        " message=" + AgentDiagnostics.Sanitize(ex == null ? "" : ex.Message));
                    AgentDiagnostics.TryQueueCrashUpload(ex == null ? "UNKNOWN" : ex.GetType().Name);
                };

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                var startupSmokeHistoryCreated = startupSmoke && AgentForm.PrepareD160StartupSmokeHistory();
                try
                {
                    Application.Run(new AgentForm(startupSmoke, autoStarted, activateEvent));
                }
                finally
                {
                    if (startupSmoke) AgentForm.CleanupD160StartupSmokeHistory(startupSmokeHistoryCreated);
                }
            }
            catch (Exception ex)
            {
                AgentDiagnostics.Write(
                    "FATAL startup type=" + ex.GetType().Name +
                    " message=" + AgentDiagnostics.Sanitize(ex.Message));
                AgentDiagnostics.TryQueueCrashUpload("STARTUP_" + ex.GetType().Name);
                if (startupSmoke)
                {
                    Console.Error.WriteLine(
                        "STARTUP_SMOKE_FAIL type=" + ex.GetType().Name +
                        " message=" + AgentDiagnostics.Sanitize(ex.Message));
                    // Diagnostic includes stack frame names only; no inputs, tokens, or session values.
                    var frames = (ex.StackTrace ?? "").Split(new[] { '\r', '\n' },
                        StringSplitOptions.RemoveEmptyEntries);
                    foreach (var frame in frames.Take(8))
                    {
                        var end = frame.IndexOf(" in ", StringComparison.Ordinal);
                        var safeFrame = end >= 0 ? frame.Substring(0, end) : frame;
                        AgentDiagnostics.Write("STARTUP_SMOKE_FRAME " +
                            AgentDiagnostics.Sanitize(safeFrame.Trim()));
                    }
                    Environment.ExitCode = 2;
                    return;
                }

                try
                {
                    MessageBox.Show(
                        "SUPRA Inventory Agent không thể khởi động.\r\n\r\n" +
                        "Lỗi: " + AgentDiagnostics.Sanitize(ex.GetType().Name + " - " + ex.Message) +
                        "\r\n\r\nĐã ghi log cục bộ để chẩn đoán.",
                        "Agent Auto Confirm Pick Pack - lỗi khởi động",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                }
                catch { }
            }
            finally
            {
                try { if (activateEvent != null) activateEvent.Dispose(); } catch { }
                try
                {
                    if (instanceMutex != null)
                    {
                        instanceMutex.ReleaseMutex();
                        instanceMutex.Dispose();
                    }
                }
                catch { }
            }
        }
    }

    internal static class AgentDiagnostics
    {
        private static readonly object Gate = new object();
        private static readonly Regex JwtPattern = new Regex(@"eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}", RegexOptions.Compiled);
        private static readonly Regex SecretPattern = new Regex(@"(?i)\b(authorization|bearer|token|password|secret|private[_ -]?key|api[_ -]?key|cookie|refresh[_ -]?token|id[_ -]?token|apisid|sid|scid|usid|x-signature(?:-nonce)?)\b\s*[:=]\s*[^\s,;]+", RegexOptions.Compiled);
        private static readonly Regex QuerySecretPattern = new Regex(@"(?i)([?&](?:auth|key|access_token|token)=)[^&\s]+", RegexOptions.Compiled);
        private static readonly Regex PickListPattern = new Regex(@"(?i)\bPL[0-9]{3,20}\b", RegexOptions.Compiled);
        internal static string DiagnosticLogFile { get; private set; }
        internal static string RelayAuditLogFile { get; private set; }
        internal static string LogFile { get { return DiagnosticLogFile; } }
        internal static Action<string> CrashUploadCallback { get; set; }
        internal static Action<string> ErrorUploadCallback { get; set; }
        internal static Action<string> DiagnosticObservationCallback { get; set; }
        private static int _errorUploadCallbackRunning;
        private static long _totalBytesWritten;

        internal static long TotalBytesWritten
        {
            get { return Math.Max(0L, Interlocked.Read(ref _totalBytesWritten)); }
        }

        internal static void Initialize()
        {
            try
            {
                var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Agent Auto Confirm Pick Pack", "RelayPoc", "Logs");
                Directory.CreateDirectory(dir);
                DiagnosticLogFile = Path.Combine(dir, "agent-complete.log");
                RelayAuditLogFile = DiagnosticLogFile;
                Write("START version=" + Assembly.GetExecutingAssembly().GetName().Version + " os=" + Environment.OSVersion.VersionString + " clr=" + Environment.Version + " process64=" + Environment.Is64BitProcess + " machine=" + Environment.MachineName);
                WriteAudit("AUDIT_START version=" + Assembly.GetExecutingAssembly().GetName().Version + " machine=" + Environment.MachineName);
            }
            catch
            {
                DiagnosticLogFile = "";
                RelayAuditLogFile = "";
            }
        }

        internal static string Sanitize(string value)
        {
            if (string.IsNullOrEmpty(value)) return "";
            var next = value.Length > 4000 ? value.Substring(0, 4000) : value;
            next = QuerySecretPattern.Replace(next, "$1[REDACTED]");
            next = SecretPattern.Replace(next, m => m.Groups[1].Value + "=[REDACTED]");
            next = JwtPattern.Replace(next, "[REDACTED_JWT]");
            next = PickListPattern.Replace(next, "PL[REDACTED]");
            return next;
        }

        internal static string SanitizeBundle(string value, int maxChars = 4_000_000)
        {
            if (string.IsNullOrEmpty(value)) return "";
            var next = value.Length > maxChars ? value.Substring(value.Length - maxChars) : value;
            next = QuerySecretPattern.Replace(next, "$1[REDACTED]");
            next = SecretPattern.Replace(next, m => m.Groups[1].Value + "=[REDACTED]");
            next = JwtPattern.Replace(next, "[REDACTED_JWT]");
            next = PickListPattern.Replace(next, "PL[REDACTED]");
            return next;
        }

        internal static string SafeUrl(string url)
        {
            try
            {
                var uri = new Uri(url);
                return uri.GetLeftPart(UriPartial.Path);
            }
            catch
            {
                return Sanitize(url);
            }
        }

        internal static void Write(string message)
        {
            AppendSanitized(DiagnosticLogFile, message);
            try
            {
                var observer = DiagnosticObservationCallback;
                if (observer != null) observer(Sanitize(message ?? ""));
            }
            catch { }
            if (!IsImmediateErrorSignal(message)) return;
            if (Interlocked.CompareExchange(ref _errorUploadCallbackRunning, 1, 0) != 0) return;
            var safeMessage = Sanitize(message ?? "UNKNOWN");
            ThreadPool.QueueUserWorkItem(_ =>
            {
                try
                {
                    var callback = ErrorUploadCallback;
                    if (callback != null) callback(safeMessage);
                }
                catch { }
                finally { Interlocked.Exchange(ref _errorUploadCallbackRunning, 0); }
            });
        }

        private static bool IsImmediateErrorSignal(string message)
        {
            if (string.IsNullOrWhiteSpace(message)) return false;
            var upper = message.ToUpperInvariant();
            if (upper.StartsWith("AGENT LOG ", StringComparison.Ordinal)) return false;

            // D160 v99 test: terminal success diagnostics include an "exceptions=0"
            // counter for analysis. That token must never turn a successful confirm
            // into an immediate error bundle. Uncertain terminal results stay urgent.
            if (upper.StartsWith("D160_DIAG TERMINAL ", StringComparison.Ordinal))
            {
                if (upper.Contains("RESULT=CONFIRMED")) return false;
                if (upper.Contains("RESULT=CONFIRM_IN_PROGRESS_OR_UNCERTAIN")) return true;
            }

            return upper.Contains("=FAIL") ||
                   upper.Contains(" ERROR ") ||
                   upper.StartsWith("ERROR ", StringComparison.Ordinal) ||
                   upper.Contains("EXCEPTION") ||
                   upper.Contains(" FATAL ");
        }

        internal static void WriteAudit(string message)
        {
            AppendSanitized(DiagnosticLogFile, "AUDIT " + (message ?? ""));
        }

        internal static void TryQueueCrashUpload(string crashType)
        {
            try
            {
                var callback = CrashUploadCallback;
                if (callback != null) callback(crashType ?? "UNKNOWN");
            }
            catch { }
        }

        private static void AppendSanitized(string path, string message)
        {
            var line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + "  " + Sanitize(message);
            try
            {
                lock (Gate)
                {
                    if (!string.IsNullOrWhiteSpace(path))
                    {
                        var serialized = line + Environment.NewLine;
                        var bytes = Encoding.UTF8.GetByteCount(serialized);
                        RotateIfNeeded(path, bytes);
                        File.AppendAllText(path, serialized, Encoding.UTF8);
                        Interlocked.Add(ref _totalBytesWritten, Math.Max(0, bytes));
                    }
                }
            }
            catch { }
        }

        private const long MaxLogBytes = 2L * 1024L * 1024L;
        private const int MaxRolledFilesPerStream = 4;

        private static void RotateIfNeeded(string path, int incomingBytes)
        {
            try
            {
                if (!File.Exists(path)) return;
                var length = new FileInfo(path).Length;
                if (length + Math.Max(0, incomingBytes) <= MaxLogBytes) return;

                var oldest = path + "." + MaxRolledFilesPerStream;
                if (File.Exists(oldest)) File.Delete(oldest);
                for (var index = MaxRolledFilesPerStream - 1; index >= 1; index--)
                {
                    var from = path + "." + index;
                    var to = path + "." + (index + 1);
                    if (File.Exists(from)) File.Move(from, to);
                }
                File.Move(path, path + ".1");
            }
            catch { }
        }

        internal static string BuildUploadSnapshot(DateTime sinceLocal, DateTime untilLocalExclusive, bool crash)
        {
            var builder = new StringBuilder();
            AppendSnapshotStream(builder, "AGENT_COMPLETE", DiagnosticLogFile, sinceLocal, untilLocalExclusive);
            var content = builder.ToString();
            var cap = crash ? 800000 : 4000000;
            if (content.Length > cap)
                content = content.Substring(Math.Max(0, content.Length - cap));
            return SanitizeBundle(content, cap);
        }

        internal static int PruneUploadedThrough(DateTime untilLocalExclusive)
        {
            if (string.IsNullOrWhiteSpace(DiagnosticLogFile)) return 0;
            var removed = 0;
            lock (Gate)
            {
                try
                {
                    var paths = new List<string>();
                    for (var i = MaxRolledFilesPerStream; i >= 1; i--)
                    {
                        var rolled = DiagnosticLogFile + "." + i;
                        if (File.Exists(rolled)) paths.Add(rolled);
                    }
                    if (File.Exists(DiagnosticLogFile)) paths.Add(DiagnosticLogFile);

                    var keep = new List<string>();
                    foreach (var path in paths)
                    {
                        foreach (var line in File.ReadAllLines(path, Encoding.UTF8))
                        {
                            DateTime at;
                            if (line.Length >= 23 &&
                                DateTime.TryParseExact(
                                    line.Substring(0, 23),
                                    "yyyy-MM-dd HH:mm:ss.fff",
                                    System.Globalization.CultureInfo.InvariantCulture,
                                    System.Globalization.DateTimeStyles.None,
                                    out at) &&
                                at < untilLocalExclusive)
                            {
                                removed++;
                                continue;
                            }
                            keep.Add(line);
                        }
                    }

                    foreach (var path in paths)
                    {
                        try { File.Delete(path); } catch { }
                    }
                    if (keep.Count > 0)
                        File.WriteAllLines(DiagnosticLogFile, keep, Encoding.UTF8);
                }
                catch { }
            }
            return removed;
        }

        private static void AppendSnapshotStream(
            StringBuilder builder,
            string title,
            string currentPath,
            DateTime sinceLocal,
            DateTime untilLocalExclusive)
        {
            if (string.IsNullOrWhiteSpace(currentPath)) return;
            var paths = new List<string>();
            for (var i = MaxRolledFilesPerStream; i >= 1; i--)
            {
                var rolled = currentPath + "." + i;
                if (File.Exists(rolled)) paths.Add(rolled);
            }
            if (File.Exists(currentPath)) paths.Add(currentPath);
            if (paths.Count == 0) return;

            // D158: do not manufacture a network bundle from stream headers alone.
            // Collect matching durable log lines first and emit the section only when
            // the checkpoint range actually contains diagnostic data.
            var stream = new StringBuilder();
            foreach (var path in paths)
            {
                try
                {
                    foreach (var line in File.ReadAllLines(path, Encoding.UTF8))
                    {
                        if (line.Length < 23) continue;
                        DateTime at;
                        if (!DateTime.TryParseExact(line.Substring(0, 23), "yyyy-MM-dd HH:mm:ss.fff",
                            System.Globalization.CultureInfo.InvariantCulture,
                            System.Globalization.DateTimeStyles.None, out at)) continue;
                        if (at >= sinceLocal && at < untilLocalExclusive) stream.AppendLine(Sanitize(line));
                    }
                }
                catch { }
            }
            if (stream.Length == 0) return;
            builder.AppendLine("===== " + title + " =====");
            builder.Append(stream);
        }

        internal static void OpenLog() { OpenDiagnosticLog(); }

        internal static void OpenDiagnosticLog()
        {
            OpenFile(DiagnosticLogFile);
        }

        internal static void OpenRelayAuditLog()
        {
            OpenFile(RelayAuditLogFile);
        }

        private static void OpenFile(string path)
        {
            try
            {
                if (!string.IsNullOrWhiteSpace(path) && File.Exists(path))
                    Process.Start("explorer.exe", "/select,\"" + path + "\"");
            }
            catch { }
        }
    }

    internal sealed class RelayHttpException : Exception
    {
        internal int StatusCode { get; private set; }
        internal string Detail { get; private set; }
        internal RelayHttpException(int statusCode, string detail, string operation)
            : base(operation + " HTTP " + statusCode + (string.IsNullOrWhiteSpace(detail) ? "" : " - " + detail))
        {
            StatusCode = statusCode;
            Detail = detail ?? "";
        }
    }

    internal sealed class AgentSession
    {
        public string IdToken;
        public string RefreshToken;
        public string UserId;
        public string AppUserId;
        public string LoginName;
        public string Role;
        public string BaseRole;
        public DateTime ExpiresUtc;
    }

    internal sealed class TransportProbeResult
    {
        internal string Name;
        internal string Result;
        internal int StatusCode;
        internal long ElapsedMs;
        internal string RequestedHost;
        internal string FinalHost;
        internal string ContentType;

        internal string Summary()
        {
            return Name + "=" + Result +
                (StatusCode > 0 ? "(" + StatusCode + ")" : "") +
                (ElapsedMs >= 0 ? "/" + ElapsedMs + "ms" : "");
        }
    }

    internal sealed partial class AgentForm : Form
    {
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly EventWaitHandle _instanceActivateEvent;
        private readonly TextBox _username = new TextBox();
        private readonly TextBox _password = new TextBox();
        private readonly Button _pair = new Button();
        private readonly Button _logout = new Button();
        private readonly Button _testOffice = new Button();
        private readonly Button _listen = new Button();
        private readonly Button _openLog = new Button();
        private readonly Button _sendLog = new Button();
        private readonly Button _openAuditLog = new Button();
        private readonly Button _probeAuth = new Button();
        private readonly Button _probeRtdb = new Button();
        private readonly Button _probeFirestore = new Button();
        private readonly Button _probeAppsScript = new Button();
        private readonly Button _probeSheets = new Button();
        private readonly Button _probeDrive = new Button();
        private readonly Button _probeAll = new Button();
        private readonly Button _wmsCapture = new Button();
        private readonly Button _wmsDesktop = new Button();
        private readonly Button _wmsLogout = new Button();
        private readonly Button _wmsTest = new Button();
        private readonly Button _browserBundleDownload = new D173ReadableDisabledButton();
        private readonly ProgressBar _browserBundleProgress = new ProgressBar();
        private readonly Label _browserBundleStatus = new Label();
        private readonly Label _agentDataStorageStatus = new Label();
        private readonly Button _openAgentDataFolder = new Button();
        private readonly Button _moveAgentDataFolder = new Button();
        private readonly Label _wmsStatus = new Label();
        private readonly Label _relay = new Label();
        private readonly Label _network = new Label();
        private readonly Label _identity = new Label();
        private readonly Label _agentAuthStatus = new Label();
        private readonly Label _agentCardTitle = new Label();
        private readonly Label _supraCardTitle = new Label();
        private readonly Label _picklistCardTitle = new Label();
        private Panel _supraCard;
        private readonly TextBox _manualPicklistQuery = new TextBox();
        private readonly Button _manualPicklistSearch = new Button();
        private readonly Button _manualPicklistConfirmAll = new Button();
        private readonly DataGridView _manualPicklistGrid = new DataGridView();
        private readonly Label _manualPicklistStatus = new Label();
        private readonly Label _agentFleetStatus = new Label();
        private readonly DataGridView _agentFleetGrid = new DataGridView();
        private readonly Label _agentSystemInfo = new Label();
        private readonly Label _updateStatus = new Label();
        private readonly Button _manualUpdate = new Button();
        private readonly Button _background = new Button();
        private readonly Button _agentExit = new Button();
        private readonly Panel _afterHoursPanel = new Panel();
        private readonly Label _afterHoursStatus = new Label();
        private readonly Button _afterHoursContinue = new Button();
        private readonly Button _afterHoursStop = new Button();
        private readonly Button _afterHoursCancel = new Button();
        private readonly Button _afterHoursEarlyStart = new Button();
        private readonly Label _supraInfo = new Label();
        private readonly ListBox _log = new ListBox();
        private readonly ListBox _auditLog = new ListBox();
        private readonly NotifyIcon _tray = new NotifyIcon();
        private readonly ToolStripMenuItem _trayStatusItem = new ToolStripMenuItem();
        private readonly SystemMonitor _systemMonitor = new SystemMonitor();
        private readonly System.Windows.Forms.Timer _trayMonitorTimer = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer _networkUiTimer = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer _guardTimer = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer _afterHoursTimer = new System.Windows.Forms.Timer();
        private long _trayMonitorRefreshRunning;
        private SystemMetrics _lastD130AgentMetrics;
        private BrowserResourceSnapshot _lastD130BrowserMetrics;
        private DateTime _lastD130ResourceSampleUtc = DateTime.MinValue;
        private long _browserStatusRefreshRunning;
        private long _readinessRefreshRunning;
        private long _afterHoursScheduleRefreshRunning;
        private DateTime _d173E140SkuEarlyWakeRetryUtc = DateTime.MinValue;
        private string _d173E140SkuEarlyWakeCompletedDay = "";
        private long _networkStatusRefreshRunning;
        private long _watchdogRefreshRunning;
        private string _agentFleetRenderSignature = "";
        private readonly TabControl _mainTabs = new TabControl();
        private readonly TabPage _overviewPage = new TabPage("Tổng quan");
        private readonly TabPage _connectionPage = new TabPage("Cài đặt");
        private readonly TabPage _wmsWebTab = new TabPage("Web Confirm");
        private readonly Button _toggleWmsTab = new Button();
        private bool _wmsTabUserHidden;
        private readonly Panel _wmsWebViewport = new Panel { Dock = DockStyle.Fill, BackColor = Color.White };
        private readonly Panel _wmsWebToolbar = new Panel {
            Dock = DockStyle.Fill, BackColor = Color.FromArgb(31, 47, 65),
            Margin = Padding.Empty
        };
        private readonly Label _wmsWebToolbarTitle = new Label {
            Text = "Web Confirm · Agent", TextAlign = ContentAlignment.MiddleLeft,
            ForeColor = Color.White,
            Font = new Font("Segoe UI Semibold", 10F, FontStyle.Bold)
        };
        private readonly Label _wmsWebEmpty = new Label {
            Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
            Text = "Web Confirm chưa sẵn sàng. Mở Web Agent để sử dụng.",
            ForeColor = Color.DimGray, Font = new Font("Segoe UI", 11F)
        };
        private readonly TabPage _auditPage = new TabPage("Nhật ký vận hành");
        private readonly TabPage _technicalPage = new TabPage("Chẩn đoán kỹ thuật");
        private readonly bool _startupSmoke;
        private readonly bool _autoStarted;
        private readonly HashSet<string> _acked = new HashSet<string>(StringComparer.Ordinal);
        private readonly PickerRateLimiter _pickerRateLimiter = new PickerRateLimiter();
        private SupraConfirmBrowser _supraBrowser;
        private volatile bool _supraBrowserReady;
        private volatile bool _supraBrowserHidden;
        private volatile bool _relayPollHealthyObserved;
        private string _supraBrowserState = "NOT_OPEN";
        private string _currentWifiName = "đang đọc...";
        private string _relayTransportState = "đang khởi tạo";
        private bool _autoAgentBrowserSuppressedByUser;
        private readonly FirestorePickerRateLimiter _firestoreRateLimiter = new FirestorePickerRateLimiter();
        private volatile FirestoreConfirmationTransport _d169LiveConfirmTransport;
        private readonly FirestoreConfirmationGuard _confirmationGuard = new FirestoreConfirmationGuard();
        private readonly FirestoreAgentSessionGate _agentSessionGate;
        private FirestoreAgentLeaderCoordinator _leaderCoordinator;
        private readonly D167SkuCoordinator _d167SkuCoordinator;
        private readonly object _sessionLock = new object();
        private AgentSession _session;
        private CancellationTokenSource _listenCts;
        private bool _allowExit;
        private bool _updateCheckRunning;
        private int _manualPicklistOperationRunning;
        // D167: automatic PDA confirmation pipeline is independent of manual Picklist commands.
        // Track both so a background WMS export yields to business ACK/confirm work.
        private int _d167AutomaticConfirmRunning;
        private long _localPdaRequests;
        private long _localAgentResponses;
        private long _localConfirmSuccess;
        private long _localConfirmFailed;
        private readonly string _agentInstanceId;
        private readonly System.Windows.Forms.Timer _updateTimer = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer _logUploadTimer = new System.Windows.Forms.Timer();
        // D171 E039 schedule/retry dedup is owned by AgentLogUploadBridge.
        private readonly AgentLogUploadBridge _agentLogBridge;
        private int _interactiveInputGuardDepth;
        private readonly AgentBusinessSchedule _businessSchedule;
        private DateTime _lastAfterHoursPromptAt = DateTime.MinValue;
        private long _lastAfterHoursPromptBoundaryMs;
        private DateTime _lastAfterHoursScheduleSyncAt = DateTime.MinValue;
        private long _d161LastOvertimeWarningUntilMs;
        private long _d161LastSleepForegroundBoundaryMs;
        private Form _d173ShiftNotice;
        private bool? _lastRelayAllowed;
        private bool? _afterHoursLayoutVisible;
        private DateTime _lastAgentDataSizeRefreshUtc = DateTime.MinValue;
        private int _agentDataSizeRefreshRunning;
        private int _browserStorageMigrationRunning;

        private static readonly string RelayDataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Agent Auto Confirm Pick Pack", "RelayPoc");
        private static readonly string SessionFile = Path.Combine(RelayDataDir, "session.bin");
        private static readonly string AgentInstanceFile = Path.Combine(RelayDataDir, "agent-instance-id.txt");
        private static readonly string AgentRoleHintFile = Path.Combine(RelayDataDir, "agent-role-hints.json");
        private static readonly string ExitVerifierFile = Path.Combine(RelayDataDir, "exit-verifier.bin");
        private static readonly string AgentLogUploadCheckpointFile = Path.Combine(RelayDataDir, "agent-log-upload-checkpoint.txt");
        private static readonly string AfterHoursStateFile = Path.Combine(RelayDataDir, "after-hours-state.txt");

        internal AgentForm(bool startupSmoke = false, bool autoStarted = false, EventWaitHandle instanceActivateEvent = null)
        {
            _startupSmoke = startupSmoke;
            _autoStarted = autoStarted;
            _instanceActivateEvent = instanceActivateEvent;
            _agentInstanceId = LoadOrCreateAgentInstanceId();
            _businessSchedule = new AgentBusinessSchedule(AfterHoursStateFile);
            _supraBrowser = new SupraConfirmBrowser(
                message => Log(message),
                () => MarkD157SuccessfulReload());
            _d167SkuCoordinator = new D167SkuCoordinator(
                _supraBrowser, SnapshotSession, EnsureFreshToken,
                () => HasAgentSession() && _supraBrowserReady &&
                      _supraBrowser != null && _supraBrowser.IsAgentOwnedMode() &&
                      _leaderCoordinator != null && _leaderCoordinator.IsLeader &&
                      !string.IsNullOrWhiteSpace(_leaderCoordinator.Generation),
                () => Interlocked.CompareExchange(ref _manualPicklistOperationRunning,0,0)!=0 ||
                      Interlocked.CompareExchange(ref _d167AutomaticConfirmRunning,0,0)!=0,
                () => _leaderCoordinator == null ? "" : _leaderCoordinator.Generation,
                _agentInstanceId,
                expected => {
                    if (_leaderCoordinator == null)
                        throw new InvalidOperationException("D167_SKU_PRIMARY_CHANGED");
                    _leaderCoordinator.EnsureD167SkuPrimaryLease(expected);
                },
                () => {
                    EnsureFreshToken();
                    var actor=SnapshotSession();
                    if(actor==null || string.IsNullOrWhiteSpace(actor.IdToken))
                        throw new InvalidOperationException("D167_AGENT_AUTH_UNAVAILABLE");
                    return D168NetworkRoute.OpenWorkerSession(
                        actor.IdToken,
                        () => HasAgentSession() && _supraBrowserReady &&
                            _leaderCoordinator!=null && _leaderCoordinator.IsLeader &&
                            Interlocked.CompareExchange(ref _manualPicklistOperationRunning,0,0)==0 &&
                            Interlocked.CompareExchange(ref _d167AutomaticConfirmRunning,0,0)==0,
                        RequestD168NetworkSwitchPermission,
                        message => Log(message));
                },
                ConfirmD167SkuWebConflict, message => Log(message));
            _d167SkuCoordinator.StatusChanged += (slots,recent,workbook,message) => {
                RenderD167SkuStatus(slots,recent,workbook,message);
                PublishD168TerminalSkuStatus(slots);
            };
            _agentSessionGate = new FirestoreAgentSessionGate(message => Log(message));
            _agentLogBridge = new AgentLogUploadBridge(
                () =>
                {
                    // A manual or scheduled log send must not forward an
                    // expired Firebase ID token to Apps Script. Refresh only
                    // when the existing session is near expiry, not on a timer.
                    // SafeSession catches refresh failures and retains pending.
                    EnsureFreshToken();
                    return SnapshotSession();
                },
                _agentInstanceId,
                AgentLogUploadCheckpointFile,
                message => Log(message));
            AgentDiagnostics.CrashUploadCallback = crashType => _agentLogBridge.TryQueueCrashSnapshot(crashType);
            // D168: all error evidence stays local until a scheduled or explicit log boundary.
            AgentDiagnostics.ErrorUploadCallback = null;
            AgentDiagnostics.DiagnosticObservationCallback = message =>
                _agentLogBridge.ObserveDiagnostic(message);
            Text = "SUPRA Inventory - Relay Test v" + AgentConfig.AgentBuild;
            Width = 780;
            Height = 680;
            MinimumSize = new Size(780, 680);
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Segoe UI", 9F);
            FormBorderStyle = FormBorderStyle.None;
            MaximizeBox = false;

            Controls.Add(new Label { Left = 18, Top = 16, Width = 726, Height = 30, Text = "SUPRA INVENTORY - RELAY TEST AGENT", Font = new Font("Segoe UI", 14F, FontStyle.Bold) });
            _relay.SetBounds(18, 52, 726, 24); _relay.Text = "Relay: chưa kết nối"; Controls.Add(_relay);
            _network.SetBounds(18, 78, 726, 24); _network.Text = "Wi-Fi: đang đọc..."; Controls.Add(_network);
            _identity.SetBounds(18, 104, 726, 24); _identity.Text = "Agent: chưa ghép"; Controls.Add(_identity);

            Controls.Add(new Label { Left = 18, Top = 140, Width = 90, Text = "ADMIN" });
            _username.SetBounds(110, 136, 180, 26); Controls.Add(_username);
            Controls.Add(new Label { Left = 305, Top = 140, Width = 70, Text = "Mật khẩu" });
            _password.SetBounds(375, 136, 160, 26); _password.UseSystemPasswordChar = true; Controls.Add(_password);
            _pair.SetBounds(545, 135, 105, 28); _pair.Text = "Đăng nhập"; _pair.Click += (s, e) => Task.Run(() => PairLogin()); Controls.Add(_pair);
            _logout.Text = "Đăng xuất Agent"; _logout.Enabled = false;
            _logout.Click += (s, e) => RequestProtectedAgentLogout();

            _testOffice.SetBounds(18, 176, 135, 32); _testOffice.Text = "Test Firestore"; _testOffice.Enabled = false;
            _testOffice.Click += (s, e) => Task.Run(() => TestOffice()); Controls.Add(_testOffice);
            _listen.SetBounds(160, 176, 135, 32); _listen.Text = "Nghe relay"; _listen.Enabled = false;
            _listen.Click += (s, e) => { if (_listenCts == null) StartListening(); else StopListening(); }; Controls.Add(_listen);
            _openLog.SetBounds(302, 176, 105, 32); _openLog.Text = "Mở log";
            _openLog.Click += (s, e) => AgentDiagnostics.OpenLog(); Controls.Add(_openLog);
            Controls.Add(new Label { Left = 560, Top = 178, Width = 184, Height = 38, Text = "Confirm PickList qua Web; Agent không lấy phiên Supra.", ForeColor = Color.DimGray });

            Controls.Add(new Label { Left = 18, Top = 220, Width = 726, Height = 20, Text = "Probe transport Office — chỉ GET/read-only, không tạo dữ liệu:", ForeColor = Color.DimGray });

            _probeAuth.SetBounds(18, 242, 92, 32); _probeAuth.Text = "Auth";
            _probeAuth.Click += (s, e) => Task.Run(() => ProbeFirebaseAuth()); Controls.Add(_probeAuth);

            _probeRtdb.SetBounds(116, 242, 92, 32); _probeRtdb.Text = "RTDB";
            _probeRtdb.Click += (s, e) => Task.Run(() => ProbeRtdb()); Controls.Add(_probeRtdb);

            _probeFirestore.SetBounds(214, 242, 100, 32); _probeFirestore.Text = "Firestore";
            _probeFirestore.Click += (s, e) => Task.Run(() => ProbeFirestore()); Controls.Add(_probeFirestore);

            _probeAppsScript.SetBounds(320, 242, 100, 32); _probeAppsScript.Text = "Apps Script";
            _probeAppsScript.Click += (s, e) => Task.Run(() => ProbeAppsScript()); Controls.Add(_probeAppsScript);

            _probeSheets.SetBounds(426, 242, 92, 32); _probeSheets.Text = "Sheets";
            _probeSheets.Click += (s, e) => Task.Run(() => ProbeSheets()); Controls.Add(_probeSheets);

            _probeDrive.SetBounds(524, 242, 92, 32); _probeDrive.Text = "Drive";
            _probeDrive.Click += (s, e) => Task.Run(() => ProbeDrive()); Controls.Add(_probeDrive);

            _probeAll.SetBounds(622, 242, 122, 32); _probeAll.Text = "TEST TẤT CẢ";
            _probeAll.Click += (s, e) => Task.Run(() => ProbeAllTransports()); Controls.Add(_probeAll);

            Controls.Add(new Label { Left = 18, Top = 286, Width = 726, Height = 20, Text = "Supra — người dùng đăng nhập trực tiếp trên Web Confirm; Agent không lấy phiên:", ForeColor = Color.DimGray });
            _wmsCapture.SetBounds(18, 308, 172, 32); _wmsCapture.Text = "Mở trình duyệt Agent";
            _wmsCapture.Click += (sender, e) => Task.Run(() => OpenSupraConfirmBrowser(false)); Controls.Add(_wmsCapture);
            _wmsDesktop.SetBounds(198, 308, 176, 32); _wmsDesktop.Text = "Mở trình duyệt Desktop";
            _wmsDesktop.Click += (sender, e) => Task.Run(() => OpenSupraConfirmBrowser(true)); Controls.Add(_wmsDesktop);
            _wmsTest.SetBounds(382, 308, 142, 32); _wmsTest.Text = "KIỂM TRA WEB";
            _wmsTest.Click += (sender, e) => Task.Run(() => TestSupraBrowser()); Controls.Add(_wmsTest);
            _wmsStatus.SetBounds(532, 311, 212, 28); _wmsStatus.Text = "Web Confirm: chưa mở"; Controls.Add(_wmsStatus);
            SetProbeButtonsEnabled(false);

            _log.SetBounds(18, 356, 726, 255); Controls.Add(_log);

            BuildProfessionalLayout();
            StartD173E175NetworkWatch();
            // Own-PID native window hook; keeps framework helper windows off Taskbar
            // without hiding the Agent form or changing the GDI+/message pump.
            Shown += (s, e) => D173E123WindowAudit.StartOwnedHelperVisibilityGuard(AgentDiagnostics.Write);

            var menu = new ContextMenuStrip();
            menu.Items.Add("Mở Agent", null, (s, e) => RestoreFromTray());
            menu.Items.Add("Mở log", null, (s, e) => AgentDiagnostics.OpenLog());
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Tắt Agent...", null, (s, e) => RequestProtectedExit());
            _tray.Text = "Agent Auto Confirm Pick Pack";
            try { _tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application; }
            catch { _tray.Icon = SystemIcons.Application; }
            try { Icon = _tray.Icon; } catch { }
            _tray.ContextMenuStrip = menu; _tray.Visible = true;
            EnsureD128OverlayTrayMenu();
            _tray.DoubleClick += (s, e) => RestoreFromTray();

            // D088: minimize/user-close hides the window from taskbar and leaves the Agent in System Tray.
            FormClosing += (s, e) =>
            {
                if (!_allowExit && e.CloseReason == CloseReason.UserClosing)
                {
                    if (HasAgentSession())
                    {
                        e.Cancel = true;
                        BeginInvoke(new Action(RequestProtectedExit));
                        return;
                    }
                    AgentRuntimeGuard.MarkPlannedExit();
                    _allowExit = true;
                }
                if (e.CloseReason == CloseReason.WindowsShutDown) AgentRuntimeGuard.MarkPlannedExit();
                try
                {
                    _agentLogBridge.SealPlannedExit(
                        e.CloseReason == CloseReason.WindowsShutDown ? "windows_shutdown" : "planned_exit");
                }
                catch { }
                D173E123WindowAudit.StopOwnedHelperVisibilityGuard();
                StopListening();
                StopD134AgentSync();
                StopLeaderCoordination();
                try { _d167SkuCoordinator.Dispose(); } catch {}
                _trayMonitorTimer.Stop();
                _logUploadTimer.Stop();
                _afterHoursTimer.Stop();
                DropApi();
                try { if (_supraBrowser != null) _supraBrowser.Dispose(); } catch { }
                _tray.Visible = false;
            };

            _networkUiTimer.Interval = 60000;
            _networkUiTimer.Tick += (s, e) => QueueNetworkStatusRefresh();

            _guardTimer.Interval = 60000;
            _guardTimer.Tick += (s, e) => QueueWatchdogRefresh();

            // Desktop resource selector starts at 1 second. Its initial SelectedIndex
            // is assigned before SelectedIndexChanged is wired, so do not reset
            // the existing timer back to the legacy 5-second cadence here.
            _trayMonitorTimer.Interval = 1000;
            _trayMonitorTimer.Tick += (s, e) => UpdateTrayMonitor();

            _afterHoursTimer.Interval = 1000;
            _afterHoursTimer.Tick += (s, e) =>
            {
                if (InteractiveTextEntryActive()) return;
                CheckAfterHoursSchedule();
                RefreshBrowserBundleUi();
                QueueAgentDataStorageRefresh();
                RefreshD130ResourceClock();
            };

            // D161: Agent update is manual-only. No startup check and no 30-minute timer.
            _updateTimer.Stop();

            _logUploadTimer.Interval = 60 * 1000;
            // D171 E039: local due-check only, no token refresh/provider work each minute.
            _logUploadTimer.Tick += (s, e) =>
            {
                if (!_agentLogBridge.ShouldRunScheduledOrRetry()) return;
                Task.Run(() =>
                {
                    try { EnsureFreshToken(); } catch { }
                    _agentLogBridge.TryQueueScheduledSnapshot();
                    Ui(() => _d160LogStatus.Text = _agentLogBridge.StatusSummary());
                });
            };

            Shown += (s, e) =>
            {
                ApplyWorkingAreaMaximum();
                _d173MaximizeLock = true;
                UpdateTrayMonitor();

                if (_startupSmoke)
                {
                    RefreshD173E038Sidebar();
                    var d169TabsPass = D169TabHeaderLayoutSelfTest();
                    var d173ApprovedUsagePass = D173ApprovedUsageVisualSmoke();
                    if (!D160StartupSmokeLifecycleReady() || !d169TabsPass ||
                        !d173ApprovedUsagePass)
                    {
                        AgentDiagnostics.Write("STARTUP_SMOKE FAIL history_or_tabs_or_usage_visual=false");
                        Environment.ExitCode = 3;
                    }
                    else
                    {
                        AgentDiagnostics.Write("STARTUP_SMOKE PASS shell=ready d160_history_overlay=true d169_tabs=PASS d173_usage_native_layout=PASS");
                        Environment.ExitCode = 0;
                    }
                    _allowExit = true;
                    BeginInvoke(new Action(Close));
                    return;
                }

                _guardTimer.Start();
                _networkUiTimer.Start();
                QueueNetworkStatusRefresh();
                _trayMonitorTimer.Start();
                _logUploadTimer.Start();
                _afterHoursTimer.Start();
                AgentBrowserBundle.CleanupObsoleteBackground(message => Log(message));
                QueueAgentDataStorageRefresh(true);
                CheckAfterHoursSchedule(true);
                if (_autoStarted)
                {
                    BeginInvoke(new Action(() =>
                    {
                        MinimizeToTray();
                        _tray.ShowBalloonTip(1500, "Agent Auto Confirm Pick Pack", "Agent đã tự khởi động cùng Windows.", ToolTipIcon.Info);
                    }));
                }
                if (_instanceActivateEvent != null)
                    Task.Run(() => ListenForSecondLaunch());
                Task.Run(() => StartupSequence());
            };
        }

        // Runs on the real Windows Forms UI thread under --startup-smoke.
        // The old source-only tests could not detect the v134 dock overlap.
        private bool D169TabHeaderLayoutSelfTest()
        {
            try
            {
                var expected = new[] { _overviewPage, _connectionPage, _d167SkuPage, _wmsWebTab };
                var ready = expected.All(page => _mainTabs.TabPages.Contains(page)) &&
                    _d173SidebarNav.Controls.OfType<Button>().Count() >= expected.Length-1 &&
                    _wmsWebToolbar.Parent != null &&
                    _mainTabs.TabPages.Contains(_wmsWebTab) &&
                    D173ResponsiveTopMode(1670) == 3 &&
                    D173ResponsiveTopMode(1030) == 2 &&
                    D173ResponsiveTopMode(550) == 1;
                AgentDiagnostics.Write("D173_E038_SIDEBAR_SMOKE " + (ready ? "PASS" : "FAIL") +
                    " visible_authorized_tabs=" + _d173SidebarNav.Controls.OfType<Button>().Count());
                return ready;
            }
            catch (Exception ex)
            {
                AgentDiagnostics.Write("D173_E038_SIDEBAR_SMOKE FAIL type=" + ex.GetType().Name);
                return false;
            }
        }

        // Pure breakpoint policy; also verified by the native startup smoke.
        private static int D173ResponsiveTopMode(int viewportWidth)
        {
            return viewportWidth >= 1180 ? 3 : (viewportWidth >= 710 ? 2 : 1);
        }

        private void BuildProfessionalLayout()
        {
            SuspendLayout();
            Controls.Clear();

            Text = "Agent Auto Confirm Pick Pack v" + AgentConfig.AgentBuild;
            Width = 1120;
            Height = 790;
            // Never force 720px minimum on a 720p desktop with a taskbar.
            // Use the active monitor working area; the inner overview scrolls instead.
            var initialWorkArea = Screen.FromControl(this).WorkingArea;
            MinimumSize = new Size(Math.Min(900, initialWorkArea.Width),
                Math.Min(560, initialWorkArea.Height));
            BackColor = Color.FromArgb(243, 246, 248);
            ControlBox = true;
            MaximizeBox = false; // D173-E038: maximized desktop/tray only.
            MinimizeBox = true;
            ShowInTaskbar = true;
            FormBorderStyle = FormBorderStyle.None;
            ApplyWorkingAreaMaximum();

            var shell = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                RowCount = 4,
                ColumnCount = 1,
                Margin = Padding.Empty,
                Padding = Padding.Empty
            };
            shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 0F));
            shell.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
            shell.RowStyles.Add(new RowStyle(SizeType.Absolute, 24F));
            shell.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));

            var chrome = new Panel
            {
                Visible = false,
                Dock = DockStyle.Fill,
                BackColor = Color.FromArgb(31, 47, 58),
                Margin = Padding.Empty
            };
            var chromeTitle = new Label
            {
                Left = 14,
                Top = 8,
                Width = 920,
                Height = 24,
                Text = "Agent Auto Confirm Pick Pack v" + AgentConfig.AgentBuild,
                ForeColor = Color.White,
                Font = new Font("Segoe UI Semibold", 9.5F, FontStyle.Bold)
            };
            var minimize = new Button
            {
                Dock = DockStyle.Right,
                Width = 48,
                Text = "—",
                FlatStyle = FlatStyle.Flat,
                ForeColor = Color.White,
                BackColor = Color.FromArgb(31, 47, 58),
                TabStop = false
            };
            minimize.FlatAppearance.BorderSize = 0;
            minimize.Click += (s, e) => MinimizeToTray();
            chrome.MouseDown += BeginMainWindowDrag;
            chromeTitle.MouseDown += BeginMainWindowDrag;
            chrome.Controls.Add(chromeTitle);
            chrome.Controls.Add(minimize);

            _mainTabs.Dock = DockStyle.Fill;
            _mainTabs.Font = new Font("Segoe UI", 9F);
            foreach (var page in new[] { _overviewPage, _connectionPage })
                page.BackColor = Color.FromArgb(243, 246, 248);
            _overviewPage.AutoScroll = false;
            _mainTabs.TabPages.Add(_overviewPage);
            _mainTabs.TabPages.Add(_connectionPage);
            _mainTabs.TabPages.Add(_d167SkuPage);
            _wmsWebTab.BackColor = Color.White;
            _wmsWebTab.Padding = Padding.Empty;
            _wmsWebViewport.Controls.Add(_wmsWebEmpty);
            var webTabLayout = new TableLayoutPanel {
                Dock = DockStyle.Fill, RowCount = 2, ColumnCount = 1,
                Margin = Padding.Empty, Padding = Padding.Empty
            };
            webTabLayout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44F));
            webTabLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
            webTabLayout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            _wmsWebToolbar.Controls.Add(_wmsWebToolbarTitle);
            _wmsWebToolbar.Resize += (s, e) => LayoutE143WebToolbar();
            webTabLayout.Controls.Add(_wmsWebToolbar, 0, 0);
            webTabLayout.Controls.Add(_wmsWebViewport, 0, 1);
            _wmsWebTab.Controls.Add(webTabLayout);
            _wmsWebViewport.Resize += (s, e) => SizeEmbeddedWmsViewport();
            _mainTabs.TabPages.Add(_wmsWebTab);
            InitD167SkuTab();
            _mainTabs.Selecting += (s, e) =>
            {
                if (ReferenceEquals(e.TabPage, _d167SkuPage) &&
                    _d173E175ClassificationVerified && !_d173E175WorkerVerified)
                    e.Cancel = true;
            };
            _mainTabs.SelectedIndexChanged += (s, e) =>
            {
                if (_mainTabs.SelectedTab == _overviewPage && _leaderCoordinator != null)
                    _leaderCoordinator.RequestFleetRefresh();
                if (_mainTabs.SelectedTab == _d167SkuPage && _d167SkuCoordinator != null)
                    _d167SkuCoordinator.RequestStatus();
                if (_mainTabs.SelectedTab == _wmsWebTab)
                    ActivateEmbeddedWmsTab();
                // E141: the separate owned WMS window remains visible while
                // Agent switches tabs. Never hide a live WMS session on tab change.
            };

            var footer = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = Color.FromArgb(243, 246, 248),
                Margin = Padding.Empty
            };
            var footerCredit = new Label
            {
                Dock = DockStyle.Right,
                Width = 360,
                TextAlign = ContentAlignment.MiddleRight,
                Padding = new Padding(0, 0, 12, 0),
                Text = "Phát triển hệ thống · tamnv2 | Pick Pack 1291",
                ForeColor = Color.FromArgb(105, 117, 128),
                Font = new Font("Segoe UI", 8F, FontStyle.Regular)
            };
            footer.Controls.Add(footerCredit);

            // D169 v135: two exclusive layout rows. v134 used Dock=Fill and
            // BringToFront in the same Panel, which overlaid the normal tab
            // headers (Tổng quan/Cài đặt/SKU). Never overlap the TabControl.
            var tabShell = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                RowCount = 2,
                ColumnCount = 1,
                Margin = Padding.Empty,
                Padding = Padding.Empty
            };
            // D173-E036: the overview owns browser controls; remove the duplicate
            // top-right toolbar and its wasted 38px row without touching WMS.
            tabShell.RowStyles.Add(new RowStyle(SizeType.Absolute, 0F));
            tabShell.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
            tabShell.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            var tabActions = new Panel
            {
                Dock = DockStyle.Fill,
                Margin = Padding.Empty,
                BackColor = Color.FromArgb(243, 246, 248),
                Padding = new Padding(8, 3, 12, 3)
            };
            _toggleWmsTab.Dock = DockStyle.Right;
            _toggleWmsTab.Width = 190;
            _toggleWmsTab.Text = "Ẩn tab trình duyệt";
            _toggleWmsTab.FlatStyle = FlatStyle.System;
            // E143: Web tab is permanent; no hide/show user command.
            tabActions.Controls.Add(_toggleWmsTab);
            tabActions.Visible = false;
            _toggleWmsTab.Visible = false;
            _mainTabs.Margin = Padding.Empty;
            tabShell.Controls.Add(tabActions, 0, 0);
            InstallD173E038Sidebar(tabShell, tabActions);
            InitializeD173VpsUsage();
            Shown += (sender, args) => InitializeD173ThemeControlsOnce();

            shell.Controls.Add(chrome, 0, 0);
            shell.Controls.Add(tabShell, 0, 1);
            shell.Controls.Add(footer, 0, 2);
            Controls.Add(shell);

            // Tổng quan - bố cục cố định, không cuộn toàn trang.
            var overviewLayout = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                RowCount = 2,
                ColumnCount = 3,
                Margin = Padding.Empty,
                Padding = new Padding(12)
            };
            overviewLayout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 34F));
            overviewLayout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33F));
            overviewLayout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33F));
            overviewLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 40F));
            overviewLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 60F));
            _overviewPage.Controls.Add(overviewLayout);
            // E047: Agent in full left column; Supra above PickList in center.
            var d173MiddleStack = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 2, ColumnCount = 1, Margin = Padding.Empty };
            d173MiddleStack.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            d173MiddleStack.RowStyles.Add(new RowStyle(SizeType.Percent, 44F));
            d173MiddleStack.RowStyles.Add(new RowStyle(SizeType.Percent, 56F));

            // Hệ thống Agent - gọn, tối đa 5 dòng Agent trước khi cuộn trong bảng.
            var agentCard = NewCard(0, 0, 1040, 320);
            agentCard.Dock = DockStyle.Fill;
            agentCard.AutoScroll = false;
            agentCard.AutoScrollMinSize = Size.Empty;
            agentCard.Margin = new Padding(0, 0, 0, 8);
            _agentCardTitle.SetBounds(16, 10, 980, 24);
            _agentCardTitle.Text = "Hệ thống Agent | Chưa đăng nhập";
            _agentCardTitle.Font = new Font("Segoe UI Semibold", 12F, FontStyle.Bold);
            _agentCardTitle.ForeColor = Color.FromArgb(24, 43, 55);
            _agentCardTitle.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            agentCard.Controls.Add(_agentCardTitle);

            _agentAuthStatus.SetBounds(16, 38, 980, 20);
            _agentAuthStatus.Text = "CHƯA ĐĂNG NHẬP";
            _agentAuthStatus.ForeColor = Color.FromArgb(180, 76, 60);
            _agentAuthStatus.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            _agentAuthStatus.Visible = false;
            agentCard.Controls.Add(_agentAuthStatus);

            agentCard.Controls.Add(new Label { Name = "agent-auth-user-label", Left = 16, Top = 64, Width = 220, Height = 18, Text = "Tài khoản quản trị Agent" });
            _username.SetBounds(16, 82, 260, 27);
            _username.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            agentCard.Controls.Add(_username);

            agentCard.Controls.Add(new Label { Name = "agent-auth-password-label", Left = 288, Top = 64, Width = 102, Height = 18, Text = "Mật khẩu" });
            _password.SetBounds(288, 82, 200, 27);
            _password.UseSystemPasswordChar = true;
            KeyEventHandler submitAgentLogin = (s, e) =>
            {
                if (e.KeyCode != Keys.Enter || !_pair.Enabled) return;
                e.SuppressKeyPress = true;
                e.Handled = true;
                Task.Run(() => PairLogin());
            };
            _username.KeyDown += submitAgentLogin;
            _password.KeyDown += submitAgentLogin;
            agentCard.Controls.Add(_password);

            _pair.SetBounds(500, 80, 108, 31);
            _pair.Text = "Đăng nhập";
            agentCard.Controls.Add(_pair);

            _logout.SetBounds(618, 80, 108, 31);
            _logout.Text = "Đăng xuất Agent";
            _logout.Enabled = false;
            agentCard.Controls.Add(_logout);

            _manualUpdate.SetBounds(736, 80, 150, 31);
            _manualUpdate.Text = "Cập nhật";
            _manualUpdate.Click += (s, e) =>
            {
                var answer = MessageBox.Show(
                    "Kiểm tra kênh cập nhật Agent tin cậy? Nếu có bản mới, hệ thống sẽ tải, kiểm tra SHA-256 rồi khởi động lại Agent.",
                    "Cập nhật Agent",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question,
                    MessageBoxDefaultButton.Button2);
                if (answer == DialogResult.Yes)
                    Task.Run(() => TryAutoUpdate(false));
            };
            agentCard.Controls.Add(_manualUpdate);

            _background.SetBounds(886, 80, 120, 31);
            _background.Text = "Chạy nền";
            _background.Click += (s, e) => MinimizeToTray();
            _background.TabStop = false;
            agentCard.Controls.Add(_background);
            // E175: button delegates to the existing OTP/password-protected exit.
            _agentExit.Name = "AgentExitButton";
            _agentExit.Text = "Tắt Agent";
            _agentExit.FlatStyle = FlatStyle.Flat;
            _agentExit.Click += (sender, args) => RequestProtectedExit();
            agentCard.Controls.Add(_agentExit);
            InitializeD173E175NetworkCapability(agentCard);

            _identity.SetBounds(16, 118, 310, 20);
            _relay.SetBounds(336, 118, 310, 20);
            _network.SetBounds(656, 118, 350, 20);
            _identity.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            _relay.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            _network.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            _identity.AutoEllipsis = true;
            _relay.AutoEllipsis = true;
            _network.AutoEllipsis = true;
            agentCard.Controls.Add(_identity);
            agentCard.Controls.Add(_relay);
            agentCard.Controls.Add(_network);

            _agentFleetStatus.SetBounds(16, 144, 990, 20);
            _agentFleetStatus.Text = "Cụm Agent: đang đồng bộ...";
            _agentFleetStatus.ForeColor = Color.FromArgb(50, 70, 82);
            _agentFleetStatus.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            agentCard.Controls.Add(_agentFleetStatus);

            _agentFleetGrid.SetBounds(16, 168, 990, 146);
            _agentFleetGrid.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            _agentFleetGrid.AllowUserToAddRows = false;
            _agentFleetGrid.AllowUserToDeleteRows = false;
            _agentFleetGrid.AllowUserToResizeRows = false;
            _agentFleetGrid.MultiSelect = false;
            _agentFleetGrid.ReadOnly = true;
            _agentFleetGrid.RowHeadersVisible = false;
            _agentFleetGrid.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            _agentFleetGrid.AutoGenerateColumns = false;
            _agentFleetGrid.BackgroundColor = Color.White;
            _agentFleetGrid.BorderStyle = BorderStyle.FixedSingle;
            _agentFleetGrid.ScrollBars = ScrollBars.None;
            _agentFleetGrid.ColumnHeadersHeightSizeMode = DataGridViewColumnHeadersHeightSizeMode.DisableResizing;
            _agentFleetGrid.ColumnHeadersHeight = 25;
            _agentFleetGrid.RowTemplate.Height = 24;
            _agentFleetGrid.Columns.Clear();
            _agentFleetGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "Admin", HeaderText = "Tài khoản", Width = 155 });
            _agentFleetGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "Machine", HeaderText = "Máy", Width = 190 });
            _agentFleetGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "Role", HeaderText = "Vai trò", Width = 120 });
            _agentFleetGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "Supra", HeaderText = "Web Confirm", Width = 110 });
            _agentFleetGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "Version", HeaderText = "Phiên bản", Width = 95 });
            _agentFleetGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "LastSeen", HeaderText = "Cập nhật", AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill });
            agentCard.Controls.Add(_agentFleetGrid);

            // Hai label này vẫn là state nội bộ cho updater/diagnostics nhưng không chiếm UI Tổng quan.
            _agentSystemInfo.Visible = false;
            _updateStatus.Visible = false;

            _afterHoursPanel.SetBounds(16, 163, 990, 88);
            _afterHoursPanel.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            _afterHoursPanel.BackColor = Color.FromArgb(255, 247, 226);
            _afterHoursPanel.BorderStyle = BorderStyle.FixedSingle;
            _afterHoursStatus.SetBounds(10, 7, 470, 24);
            _afterHoursStatus.AutoEllipsis = true;
            _afterHoursStatus.TextAlign = ContentAlignment.MiddleLeft;
            _afterHoursStatus.ForeColor = Color.FromArgb(111, 78, 15);
            _afterHoursPanel.Controls.Add(_afterHoursStatus);
            _afterHoursContinue.Text = "Tăng ca thêm 1 giờ";
            _afterHoursContinue.Click += (s, e) => ExtendOvertimeOneHour();
            _afterHoursPanel.Controls.Add(_afterHoursContinue);
            _afterHoursStop.Text = "Đúng giờ về";
            _afterHoursStop.Click += (s, e) => SetAfterHoursDecision(AfterHoursDecision.STOP);
            _afterHoursPanel.Controls.Add(_afterHoursStop);
            _afterHoursCancel.Text = "Huỷ tăng ca";
            _afterHoursCancel.Click += (s, e) => CancelActiveOvertime();
            _afterHoursCancel.Visible = false;
            _afterHoursPanel.Controls.Add(_afterHoursCancel);
            _afterHoursEarlyStart.Text = "Bật sớm trước 05:45";
            _afterHoursEarlyStart.Click += (s, e) => HandleSleepingScheduleAction();
            _afterHoursEarlyStart.Visible = false;
            _afterHoursPanel.Controls.Add(_afterHoursEarlyStart);
            _afterHoursPanel.Visible = false;
            agentCard.Controls.Add(_afterHoursPanel);
            agentCard.Resize += (s, e) =>
            {
                ApplyD119AuthenticatedLayout(HasAgentSession());
            };
            overviewLayout.Controls.Add(agentCard, 0, 0);

            // Đăng nhập Supra - trạng thái trình duyệt, tải bundle và dung lượng dữ liệu cục bộ.
            _supraCard = NewCard(0, 0, 1040, 96);
            _supraCard.Dock = DockStyle.Fill;
            _supraCard.AutoScroll = false;
            _supraCard.AutoScrollMinSize = Size.Empty;
            _supraCard.Margin = new Padding(0, 0, 0, 8);
            // E143: Web tab is always present; no hide/show-tab button.
            _toggleWmsTab.Visible = false;
            _supraCardTitle.SetBounds(16, 10, 980, 24);
            _supraCardTitle.Text = "Đăng nhập Supra | Chưa sẵn sàng";
            _supraCardTitle.Font = new Font("Segoe UI Semibold", 12F, FontStyle.Bold);
            _supraCardTitle.ForeColor = Color.FromArgb(24, 43, 55);
            _supraCardTitle.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            _supraCard.Controls.Add(_supraCardTitle);
            _wmsStatus.SetBounds(16, 42, 300, 22);
            _wmsStatus.Text = "Web Confirm: chưa mở";
            _supraCard.Controls.Add(_wmsStatus);
            _supraInfo.SetBounds(320, 42, 410, 22);
            _supraInfo.Text = "HY1 · Trình duyệt chưa mở";
            _supraInfo.ForeColor = Color.FromArgb(88, 104, 115);
            _supraInfo.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            _supraCard.Controls.Add(_supraInfo);
            _wmsCapture.SetBounds(16, 72, 188, 32);
            _wmsCapture.Text = "Mở trình duyệt Agent";
            _wmsCapture.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            _supraCard.Controls.Add(_wmsCapture);
            _wmsDesktop.SetBounds(212, 72, 198, 32);
            _wmsDesktop.Text = "Mở trình duyệt Desktop";
            _wmsDesktop.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            _supraCard.Controls.Add(_wmsDesktop);
            _wmsLogout.SetBounds(16, 110, 138, 30);
            _wmsLogout.Text = "Bảo vệ Web";
            _wmsLogout.Enabled = false;
            _wmsLogout.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            _wmsLogout.Click += (sender, e) => ToggleE141BrowserInput();
            _wmsWebToolbar.Controls.Add(_wmsLogout);
            E141InitWebMonitorButton();
            InitE196BrowserSessionButton();
            LayoutE143WebToolbar();
            _wmsTest.SetBounds(162, 110, 108, 30);
            _wmsTest.Text = "Kiểm tra";
            _wmsTest.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            _supraCard.Controls.Add(_wmsTest);

            _browserBundleDownload.SetBounds(278, 110, 180, 30);
            _browserBundleDownload.Text = "Tải Web Agent";
            _browserBundleDownload.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            _browserBundleDownload.Click += (sender, e) => StartAgentBrowserDownload();
            _supraCard.Controls.Add(_browserBundleDownload);

            _browserBundleProgress.SetBounds(16, 148, 442, 18);
            _browserBundleProgress.Minimum = 0;
            _browserBundleProgress.Maximum = 100;
            _browserBundleProgress.Value = 0;
            _browserBundleProgress.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            _supraCard.Controls.Add(_browserBundleProgress);

            _browserBundleStatus.SetBounds(16, 170, 500, 24);
            _browserBundleStatus.Text = "Trình duyệt Agent: chưa tải";
            _browserBundleStatus.ForeColor = Color.FromArgb(88, 104, 115);
            _browserBundleStatus.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            _browserBundleStatus.AutoEllipsis = true;
            _supraCard.Controls.Add(_browserBundleStatus);

            _agentDataStorageStatus.SetBounds(524, 170, 220, 24);
            _agentDataStorageStatus.Text = "Dữ liệu Agent: đang tính...";
            _agentDataStorageStatus.ForeColor = Color.FromArgb(88, 104, 115);
            _agentDataStorageStatus.AutoEllipsis = true;
            _supraCard.Controls.Add(_agentDataStorageStatus);

            _openAgentDataFolder.SetBounds(752, 166, 116, 28);
            _openAgentDataFolder.Text = "Mở thư mục dữ liệu";
            _openAgentDataFolder.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _openAgentDataFolder.Click += (sender, e) => OpenAgentDataFolder();
            _supraCard.Controls.Add(_openAgentDataFolder);

            _moveAgentDataFolder.SetBounds(876, 166, 120, 28);
            _moveAgentDataFolder.Text = "Đổi nơi lưu";
            _moveAgentDataFolder.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _moveAgentDataFolder.Click += (sender, e) => ChooseAndMoveAgentBrowserData();
            _supraCard.Controls.Add(_moveAgentDataFolder);

            _supraCard.Resize += (sender, e) => LayoutSupraCardControls();
            LayoutSupraCardControls();

            RefreshBrowserBundleUi();
            QueueAgentDataStorageRefresh(true);
            _supraCard.Enabled = false;
            d173MiddleStack.Controls.Add(_supraCard, 0, 0);

            // Xử lý PickList - D121 chia đều chiều cao với Agent và Supra ở cột trái.
            var directCard = NewCard(0, 0, 1040, 260);
            directCard.Dock = DockStyle.Fill;
            directCard.Margin = Padding.Empty;
            directCard.MinimumSize = Size.Empty;
            _picklistCardTitle.SetBounds(16, 10, 620, 24);
            _picklistCardTitle.Text = "Xử lý PickList | Chưa sẵn sàng";
            _picklistCardTitle.Font = new Font("Segoe UI Semibold", 12F, FontStyle.Bold);
            _picklistCardTitle.ForeColor = Color.FromArgb(24, 43, 55);
            directCard.Controls.Add(_picklistCardTitle);

            _manualPicklistQuery.SetBounds(16, 42, 360, 30);
            _manualPicklistQuery.MaxLength = 220;
            _manualPicklistQuery.KeyPress += (s, e) =>
            {
                if (char.IsControl(e.KeyChar) || char.IsDigit(e.KeyChar) || e.KeyChar == ',' || char.IsWhiteSpace(e.KeyChar))
                    return;
                e.Handled = true;
            };
            _manualPicklistQuery.KeyDown += (s, e) =>
            {
                if (e.KeyCode != Keys.Enter || !_manualPicklistSearch.Enabled) return;
                e.SuppressKeyPress = true;
                e.Handled = true;
                Task.Run(() => SearchManualPicklists());
            };
            _manualPicklistQuery.TextChanged += (s, e) =>
            {
                List<string> queries;
                var valid = TryParseManualPicklistQueries(_manualPicklistQuery.Text, out queries);
                _manualPicklistSearch.Enabled = valid && HasOperationalReadiness();
                _manualPicklistGrid.Rows.Clear();
                _manualPicklistConfirmAll.Visible = false;
                _manualPicklistStatus.Text = string.IsNullOrWhiteSpace(_manualPicklistQuery.Text)
                    ? ""
                    : (valid ? "Sẵn sàng." : "Nhập tối thiểu 3 số; có thể nhập dài hơn. Nhiều giá trị ngăn cách bằng dấu phẩy.");
            };
            directCard.Controls.Add(_manualPicklistQuery);

            _manualPicklistSearch.SetBounds(386, 40, 110, 34);
            _manualPicklistSearch.Text = "Tìm kiếm";
            _manualPicklistSearch.Enabled = false;
            _manualPicklistSearch.Click += (s, e) => Task.Run(() => SearchManualPicklists());
            directCard.Controls.Add(_manualPicklistSearch);

            _manualPicklistConfirmAll.SetBounds(506, 40, 160, 34);
            _manualPicklistConfirmAll.Text = "Xác nhận tất cả";
            _manualPicklistConfirmAll.Visible = false;
            _manualPicklistConfirmAll.Enabled = false;
            _manualPicklistConfirmAll.Click += (s, e) => Task.Run(() => ConfirmAllManualPicklists());
            directCard.Controls.Add(_manualPicklistConfirmAll);

            _manualPicklistGrid.SetBounds(16, 82, 1006, 96);
            _manualPicklistGrid.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            _manualPicklistGrid.AllowUserToAddRows = false;
            _manualPicklistGrid.AllowUserToDeleteRows = false;
            _manualPicklistGrid.AllowUserToResizeRows = false;
            _manualPicklistGrid.MultiSelect = false;
            _manualPicklistGrid.RowHeadersVisible = false;
            _manualPicklistGrid.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            _manualPicklistGrid.AutoGenerateColumns = false;
            _manualPicklistGrid.BackgroundColor = Color.White;
            _manualPicklistGrid.BorderStyle = BorderStyle.FixedSingle;
            _manualPicklistGrid.ScrollBars = ScrollBars.None;
            _manualPicklistGrid.Columns.Clear();
            _manualPicklistGrid.RowTemplate.Height = 34;
            _manualPicklistGrid.Columns.Add(new DataGridViewTextBoxColumn
            {
                Name = "PickListCode",
                HeaderText = "PickList",
                ReadOnly = true,
                Width = 310,
                MinimumWidth = 240,
                DefaultCellStyle = new DataGridViewCellStyle
                {
                    Font = new Font("Segoe UI Semibold", 11F, FontStyle.Bold),
                    ForeColor = Color.FromArgb(24, 43, 55)
                }
            });
            _manualPicklistGrid.Columns.Add(new DataGridViewButtonColumn
            {
                Name = "ConfirmAction",
                HeaderText = "Thao tác",
                Text = "Xác nhận",
                UseColumnTextForButtonValue = false,
                Width = 118,
                MinimumWidth = 100
            });
            _manualPicklistGrid.Columns.Add(new DataGridViewTextBoxColumn
            {
                Name = "ConfirmStatus",
                HeaderText = "Trạng thái",
                ReadOnly = true,
                MinimumWidth = 130,
                AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill
            });
            _manualPicklistGrid.CellContentClick += (s, e) =>
            {
                if (e.RowIndex < 0 || e.ColumnIndex < 0) return;
                if (_manualPicklistGrid.Columns[e.ColumnIndex].Name != "ConfirmAction") return;
                var actionCell = _manualPicklistGrid.Rows[e.RowIndex].Cells["ConfirmAction"];
                if (actionCell.ReadOnly) return;
                var code = Convert.ToString(_manualPicklistGrid.Rows[e.RowIndex].Cells["PickListCode"].Value) ?? "";
                if (string.IsNullOrWhiteSpace(code)) return;
                Task.Run(() => ConfirmManualPicklist(code));
            };
            directCard.Controls.Add(_manualPicklistGrid);
            directCard.AutoScroll = false;
            directCard.AutoScrollMinSize = Size.Empty;

            _manualPicklistStatus.SetBounds(16, 180, 1006, 32);
            _manualPicklistStatus.Anchor = AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;
            _manualPicklistStatus.Text = "";
            _manualPicklistStatus.Font = new Font("Segoe UI Semibold", 10.5F, FontStyle.Bold);
            _manualPicklistStatus.ForeColor = Color.FromArgb(88, 104, 115);
            directCard.Controls.Add(_manualPicklistStatus);
            directCard.Resize += (sender, e) => LayoutManualPicklistCard(directCard);
            LayoutManualPicklistCard(directCard);
            d173MiddleStack.Controls.Add(directCard, 0, 1);
            var d173DesktopCard = CreateD173DesktopCard();
            overviewLayout.Controls.Add(d173DesktopCard, 2, 0);
            InitializeD119AgentFeatures(overviewLayout);
            // E143: equal 50/50 split with independently scrollable operations
            // and sessions; adapt columns without forcing 1180px.
            var d173RosterCard = overviewLayout.GetControlFromPosition(0, 1);
            foreach (Control item in new Control[] { agentCard, d173MiddleStack,
                d173DesktopCard, d173RosterCard })
                overviewLayout.Controls.Remove(item);
            overviewLayout.ColumnStyles.Clear();
            overviewLayout.RowStyles.Clear();
            overviewLayout.ColumnCount = 1;
            overviewLayout.RowCount = 2;
            overviewLayout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            overviewLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 40F));
            overviewLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 60F));
            var d173TopViewport = new Panel {
                Dock = DockStyle.Fill, AutoScroll = false, Margin = Padding.Empty
            };
            var d173TopLayout = new TableLayoutPanel {
                ColumnCount = 3, RowCount = 1, Margin = Padding.Empty,
                Padding = Padding.Empty
            };
            d173TopViewport.Controls.Add(d173TopLayout);
            overviewLayout.Controls.Add(d173TopViewport, 0, 0);
            d173RosterCard.Dock = DockStyle.Fill;
            overviewLayout.Controls.Add(d173RosterCard, 0, 1);
            InstallD173E179NoScrollTop(overviewLayout, d173TopViewport,
                d173TopLayout, agentCard, d173MiddleStack, _supraCard,
                directCard, d173DesktopCard);

            // Kết nối
            var networkCard = NewCard(22, 24, 1040, 300);
            networkCard.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            networkCard.Controls.Add(new Label
            {
                Left = 18, Top = 14, Width = 980, Height = 28,
                Text = "Cài đặt Agent",
                Font = new Font("Segoe UI Semibold", 13F, FontStyle.Bold),
                ForeColor = Color.FromArgb(24, 43, 55)
            });
            _testOffice.SetBounds(18, 60, 150, 34); networkCard.Controls.Add(_testOffice); _testOffice.Visible = false;
            _listen.SetBounds(178, 60, 150, 34); networkCard.Controls.Add(_listen); _listen.Visible = false;
            _probeAuth.SetBounds(18, 122, 100, 32); networkCard.Controls.Add(_probeAuth); _probeAuth.Visible = false;
            _probeRtdb.SetBounds(126, 122, 100, 32); networkCard.Controls.Add(_probeRtdb); _probeRtdb.Visible = false;
            _probeFirestore.SetBounds(234, 122, 110, 32); networkCard.Controls.Add(_probeFirestore); _probeFirestore.Visible = false;
            _probeAppsScript.SetBounds(352, 122, 110, 32); networkCard.Controls.Add(_probeAppsScript); _probeAppsScript.Visible = false;
            _probeSheets.SetBounds(470, 122, 100, 32); networkCard.Controls.Add(_probeSheets); _probeSheets.Visible = false;
            _probeDrive.SetBounds(578, 122, 100, 32); networkCard.Controls.Add(_probeDrive); _probeDrive.Visible = false;
            _probeAll.SetBounds(686, 122, 140, 32); networkCard.Controls.Add(_probeAll); _probeAll.Visible = false;
            networkCard.Controls.Add(new Label
            {
                Left = 18, Top = 184, Width = 980, Height = 25,
                Text = "Kết nối nội bộ và Wi-Fi ưu tiên được Agent duy trì tự động.",
                ForeColor = Color.DimGray
            });
            var autoStartOption=new CheckBox {
                Left=18,Top=60,Width=930,Height=35,
                Text="Tự mở Agent khi đăng nhập Windows (chỉ áp dụng tài khoản máy này)",
                Checked=UserStartupRegistration.IsEnabled(),
                Font=new Font("Segoe UI",9.5F)
            };
            var restoringAutoStartChoice=false;
            autoStartOption.CheckedChanged+=(sender,args)=>{
                if(restoringAutoStartChoice)return;
                var enabled=autoStartOption.Checked;
                var confirm=MessageBox.Show(this,
                    enabled ? "Bật tự động khởi động Agent khi đăng nhập Windows?"
                        : "Tắt tự động khởi động Agent khi đăng nhập Windows?",
                    "Xác nhận tự động khởi động",MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question,MessageBoxDefaultButton.Button2);
                if(confirm!=DialogResult.Yes || !UserStartupRegistration.SetEnabled(enabled))
                {
                    if(confirm==DialogResult.Yes)
                        MessageBox.Show(this,"Không lưu được cài đặt tự khởi động. Hãy kiểm tra quyền Windows.",
                            "Cài đặt Agent",MessageBoxButtons.OK,MessageBoxIcon.Warning);
                    restoringAutoStartChoice=true;
                    autoStartOption.Checked=UserStartupRegistration.IsEnabled();
                    restoringAutoStartChoice=false;
                }
            };
            // Global startup control now belongs to the fixed sidebar footer.
            // Keep the legacy field unparented so there is never a second toggle.
            InitializeD168WorkerWifiControls(networkCard);
            // E084 keeps the legacy configuration host non-navigable; only sidebar quick actions are exposed.
            _connectionPage.Controls.Add(networkCard);


            // Nhật ký
            _auditPage.Controls.Add(new Label
            {
                Left = 18, Top = 14, Width = 760, Height = 28,
                Text = "Nhật ký vận hành PDA ↔ Agent",
                Font = new Font("Segoe UI Semibold", 10.5F)
            });
            _openAuditLog.SetBounds(900, 10, 120, 30);
            _openAuditLog.Text = "Mở file";
            _openAuditLog.Click += (s, e) => AgentDiagnostics.OpenRelayAuditLog();
            _auditPage.Controls.Add(_openAuditLog);
            _auditLog.SetBounds(18, 52, 1002, 590);
            _auditLog.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            _auditPage.Controls.Add(_auditLog);

            _technicalPage.Controls.Add(new Label
            {
                Left = 18, Top = 14, Width = 338, Height = 28,
                Text = "Chẩn đoán kỹ thuật",
                Font = new Font("Segoe UI Semibold", 10.5F)
            });
            _sendLog.SetBounds(770, 10, 120, 30);
            _sendLog.Text = "Gửi log";
            _sendLog.Click += (s, e) => Task.Run(() => _agentLogBridge.TryQueueManualSnapshot());
            _technicalPage.Controls.Add(_sendLog);
            _openLog.SetBounds(900, 10, 120, 30);
            _openLog.Text = "Mở file";
            _technicalPage.Controls.Add(_openLog);
            _log.SetBounds(18, 52, 1002, 590);
            _log.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            _technicalPage.Controls.Add(_log);

            InitializeD160Ui();
            ApplyD173AntdUiTheme(this);
            ResumeLayout(true);
        }

        private void UpdateAgentFleetGrid(List<AgentPresenceView> agents)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<List<AgentPresenceView>>(UpdateAgentFleetGrid), agents);
                return;
            }
            var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var normalized = agents ?? new List<AgentPresenceView>();
            var signature = new StringBuilder();
            foreach (var agent in normalized)
            {
                var ageBucket = Math.Max(0L, nowMs - agent.HeartbeatAtMs) / 60000L;
                signature.Append(agent.AdminUserId).Append('|')
                    .Append(agent.Machine).Append('|')
                    .Append(agent.Role).Append('|')
                    .Append(agent.WmsReady ? '1' : '0').Append('|')
                    .Append(string.Equals(agent.AgentInstanceId, _agentInstanceId, StringComparison.Ordinal)
                        ? (_supraBrowserState ?? "")
                        : "")
                    .Append('|')
                    .Append(agent.Version).Append('|')
                    .Append(ageBucket).Append(';');
            }
            var nextSignature = signature.ToString();
            if (string.Equals(_agentFleetRenderSignature, nextSignature, StringComparison.Ordinal)) return;
            _agentFleetRenderSignature = nextSignature;

            var firstVisible = -1;
            try { firstVisible = _agentFleetGrid.FirstDisplayedScrollingRowIndex; } catch { }
            var structureChanged = false;
            _agentFleetGrid.SuspendLayout();
            try
            {
                var rowIndex = 0;
                foreach (var agent in normalized)
                {
                    var ageMs = Math.Max(0L, nowMs - agent.HeartbeatAtMs);
                    var age = ageMs < 60000
                        ? "vừa xong"
                        : (ageMs < 3600000
                            ? Math.Max(1L, ageMs / 60000) + " phút"
                            : Math.Max(1L, ageMs / 3600000) + " giờ");
                    var webConfirmText = agent.WmsReady ? "Sẵn sàng" : "Chưa sẵn sàng";
                    if (string.Equals(agent.AgentInstanceId, _agentInstanceId, StringComparison.Ordinal) &&
                        string.Equals(_supraBrowserState, "READY_EMPTY", StringComparison.Ordinal))
                        webConfirmText = "Chưa có PickList";
                    var key = (agent.AgentInstanceId ?? "") + "|" + (agent.AdminUserId ?? "") + "|" + (agent.Machine ?? "");
                    var values = new object[]
                    {
                        CleanAgentUsername(agent.AdminUserId),
                        string.IsNullOrWhiteSpace(agent.Machine) ? "--" : agent.Machine,
                        agent.Role,
                        webConfirmText,
                        string.IsNullOrWhiteSpace(agent.Version) ? "--" : agent.Version,
                        age
                    };
                    DataGridViewRow row;
                    if (rowIndex < _agentFleetGrid.Rows.Count &&
                        string.Equals(_agentFleetGrid.Rows[rowIndex].HeaderCell.Tag as string, key, StringComparison.Ordinal))
                    {
                        row = _agentFleetGrid.Rows[rowIndex];
                        for (var cell = 0; cell < values.Length; cell++)
                            if (!Equals(row.Cells[cell].Value, values[cell]))
                                row.Cells[cell].Value = values[cell];
                    }
                    else
                    {
                        // Insert only a newly observed session; never clear the entire grid on heartbeat.
                        _agentFleetGrid.Rows.Insert(rowIndex, values);
                        row = _agentFleetGrid.Rows[rowIndex];
                        structureChanged = true;
                    }
                    row.HeaderCell.Tag = key;
                    rowIndex++;
                }
                while (_agentFleetGrid.Rows.Count > rowIndex)
                {
                    _agentFleetGrid.Rows.RemoveAt(_agentFleetGrid.Rows.Count - 1);
                    structureChanged = true;
                }
                if (structureChanged)
                {
                    if (firstVisible >= 0 && firstVisible < _agentFleetGrid.Rows.Count)
                        try { _agentFleetGrid.FirstDisplayedScrollingRowIndex = firstVisible; } catch { }
                    ApplyColumnSizingIfEnabled(_agentFleetGrid);
                }
            }
            finally
            {
                _agentFleetGrid.ResumeLayout(true);
            }
        }

        private static void SetD173BoundsIfChanged(Control control, int x, int y, int width, int height)
        {
            if (control == null || control.IsDisposed) return;
            var target = new Rectangle(x, y, width, height);
            if (control.Bounds != target) control.Bounds = target;
        }

        private string _d173E202AfterHoursGeometry = "";

        private void ApplyAfterHoursAgentLayout(bool visible)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<bool>(ApplyAfterHoursAgentLayout), visible);
                return;
            }

            var visibilityChanged = !_afterHoursLayoutVisible.HasValue || _afterHoursLayoutVisible.Value != visible;
            _afterHoursLayoutVisible = visible;
            if (_afterHoursPanel.Visible != visible) _afterHoursPanel.Visible = visible;
            if (!visible && !visibilityChanged) return;
            if (visible)
            {
                _agentFleetStatus.Visible = false;
                var host = _afterHoursPanel.Parent;
                var hostWidth = host == null ? 990 : host.ClientSize.Width;
                var hostHeight = host == null ? 320 : host.ClientSize.Height;
                // Schedule remains 1 Hz; repeated identical geometry must not
                // force header measurement and fleet reflow on every tick.
                var geometry = hostWidth + "|" + hostHeight + "|" + DeviceDpi +
                    "|" + _d173E182AdaptiveTopReady + "|" + _d173E175NetworkStatus.Bottom +
                    "|" + _afterHoursContinue.Visible + "|" + _afterHoursStop.Visible +
                    "|" + _afterHoursCancel.Visible + "|" + _afterHoursEarlyStart.Visible;
                if (!visibilityChanged && geometry == _d173E202AfterHoursGeometry) return;
                _d173E202AfterHoursGeometry = geometry;
                var panelWidth = Math.Max(300, hostWidth - 32);
                // One Agent header geometry authority: legacy fixed 163px offset
                // disagreed with E182 responsive header during every schedule
                // tick, moving the fleet grid back and forth.
                var panelTop = _d173E182AdaptiveTopReady && host != null
                    ? D173E182FitAgentHeader(host) + 6 : 163;
                const int panelHeight = 88;

                SetD173BoundsIfChanged(_afterHoursPanel, 16, panelTop, panelWidth, panelHeight);
                SetD173BoundsIfChanged(_afterHoursStatus, 10, 7, Math.Max(220, panelWidth - 20), 24);

                // D161 v110: lay out only the actions that are actually visible.
                // The prior branch handled "continue + stop" and "cancel-only", so the
                // normal sleeping state (only Gia hạn +1 giờ visible) left the button
                // at its default bounds under the status label.
                const int gap = 8;
                var actions = new List<Button>();
                if (_afterHoursContinue.Visible) actions.Add(_afterHoursContinue);
                if (_afterHoursStop.Visible) actions.Add(_afterHoursStop);
                if (_afterHoursCancel.Visible) actions.Add(_afterHoursCancel);
                if (_afterHoursEarlyStart.Visible) actions.Add(_afterHoursEarlyStart);
                if (actions.Count > 0)
                {
                    var usableWidth = Math.Max(240, panelWidth - 20 - (gap * (actions.Count - 1)));
                    var actionWidth = Math.Max(100, usableWidth / actions.Count);
                    var left = 10;
                    for (var i = 0; i < actions.Count; i++)
                    {
                        var width = i == actions.Count - 1
                            ? Math.Max(100, panelWidth - 10 - left)
                            : actionWidth;
                        SetD173BoundsIfChanged(actions[i], left, 48, width, 32);
                        left += width + gap;
                    }
                }

                if (_d173E182AdaptiveTopReady && host != null)
                {
                    // Let the same measured layout position the roster. Never
                    // let the one-second overtime timer overwrite those bounds.
                    D173E179FitAgentFleet(host);
                }
                else
                {
                    var gridTop = panelTop + panelHeight + 6;
                    SetD173BoundsIfChanged(_agentFleetGrid,
                        16, gridTop, Math.Max(300, hostWidth - 32),
                        Math.Max(46, hostHeight - gridTop - 12));
                    _agentFleetGrid.Visible = true;
                    _agentFleetGrid.Anchor = AnchorStyles.Top | AnchorStyles.Bottom |
                        AnchorStyles.Left | AnchorStyles.Right;
                }
                if (visibilityChanged) _afterHoursPanel.BringToFront();
            }
            else
            {
                _d173E202AfterHoursGeometry = "";
                _agentFleetStatus.Visible = true;
                ApplyD119AuthenticatedLayout(HasAgentSession());
            }
        }

        private bool IsBusinessAllowed()
        {
            // D161 v108: relay/schedule authority is independent of WMS readiness.
            // WMS readiness is enforced only by the strict pre-mutation fence.
            if (!HasAgentSession()) return false;
            if (_businessSchedule == null) return true;
            var now = _businessSchedule.NowOperational();
            if (_businessSchedule.DefaultRelayAllowed(now)) return true;
            var coordinator = _leaderCoordinator;
            return coordinator != null &&
                   coordinator.SharedRelayOverrideAllows(
                       _businessSchedule.ScheduleKey(now),
                       OperationalMs(now));
        }

        private static long OperationalMs(DateTime value)
        {
            var local = DateTime.SpecifyKind(value, DateTimeKind.Unspecified);
            return new DateTimeOffset(local, TimeSpan.FromHours(7)).ToUnixTimeMilliseconds();
        }


        // E117: sparse decision notification on the already-listened agent_sync doc.
        // Authenticated roles/vps CAS remains the authority; the hint is never accepted as a command.
        private void PublishD173CoordinationSignal(string kind, string key)
        {
            if (string.IsNullOrWhiteSpace(kind) || string.IsNullOrWhiteSpace(key)) return;
            var client = _agentSyncClient;
            AgentSession session = null;
            try { session = SnapshotSession(); } catch { }
            if (client == null || session == null) return;
            var signal = kind + "|" + key;
            Task.Run(() =>
            {
                try { client.PublishCoordinationSignal(session, signal); }
                catch (Exception ex) { Log("D173_E123_DECISION_SYNC signal=DEFER type=" + ex.GetType().Name); }
            });
        }

        private void SetAfterHoursDecision(AfterHoursDecision decision)
        {
            if (_businessSchedule == null || _leaderCoordinator == null || !HasAgentSession())
                return;

            var now = _businessSchedule.NowOperational();
            DateTime boundary;
            var overrideUntilMs = _leaderCoordinator.SharedRelayOverrideUntilMs;
            var activeUntil = overrideUntilMs > OperationalMs(now)
                ? DateTimeOffset.FromUnixTimeMilliseconds(overrideUntilMs).ToOffset(TimeSpan.FromHours(7)).DateTime
                : DateTime.MinValue;
            if (!_businessSchedule.TryGetPromptBoundary(now, activeUntil, out boundary)) return;

            var until = decision == AfterHoursDecision.CONTINUE
                ? _businessSchedule.ExtensionUntil(boundary)
                : boundary;
            var key = _businessSchedule.ScheduleKey(now);
            var published = _leaderCoordinator.PublishScheduleDecision(
                key,
                OperationalMs(boundary),
                decision.ToString(),
                OperationalMs(until));
            _lastAfterHoursScheduleSyncAt = DateTime.MinValue;
            if (!published)
            {
                _leaderCoordinator.RefreshSharedScheduleNow();
                _afterHoursStatus.Text = "Mốc giờ này đã được một Agent khác xác nhận. Đã đồng bộ quyết định hiện hành.";
                CheckAfterHoursSchedule(true);
                return;
            }

            PublishD173CoordinationSignal("SCHEDULE", key + "|" + OperationalMs(boundary) + "|" + decision);
            _lastAfterHoursPromptAt = DateTime.MinValue;
            _lastAfterHoursPromptBoundaryMs = 0L;
            TopMost = false;
            Log("AFTER_HOURS decision=" + decision +
                " boundary=" + boundary.ToString("HH:mm") +
                " relay_until=" + until.ToString("HH:mm") +
                " schedule_key=" + key +
                " role=" + _leaderCoordinator.RoleName);
            _leaderCoordinator.RequestRoleRefreshBeforeBusiness();
            Task.Run(() => _agentLogBridge.TryQueueBoundarySnapshot("OVERTIME_" + decision.ToString()));
            CheckAfterHoursSchedule(true);
        }

        private void CancelActiveOvertime()
        {
            if (_businessSchedule == null || _leaderCoordinator == null || !HasAgentSession()) return;
            var now = _businessSchedule.NowOperational();
            if (_businessSchedule.DefaultRelayAllowed(now)) return;

            var key = _businessSchedule.ScheduleKey(now);
            if (!_leaderCoordinator.SharedRelayOverrideAllows(key, OperationalMs(now)))
            {
                _afterHoursStatus.Text = "Không còn tăng ca đang hoạt động.";
                CheckAfterHoursSchedule(true);
                return;
            }

            var confirm = MessageBox.Show(
                "Huỷ tăng ca ngay? App/PDA và Web sẽ chuyển sang trạng thái nghỉ sau khi lệnh được đồng bộ.",
                "Huỷ tăng ca",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button2);
            if (confirm != DialogResult.Yes) return;

            var cancelAtMs = OperationalMs(now);
            if (!_leaderCoordinator.PublishCancelOvertime(key, cancelAtMs))
            {
                _afterHoursStatus.Text = "Chưa huỷ được tăng ca · kiểm tra kết nối rồi thử lại.";
                return;
            }

            PublishD173CoordinationSignal("SCHEDULE", key + "|" + cancelAtMs + "|CANCEL");
            _lastAfterHoursPromptAt = DateTime.MinValue;
            _lastAfterHoursPromptBoundaryMs = 0L;
            _leaderCoordinator.RequestRoleRefreshBeforeBusiness();
            Log("AFTER_HOURS cancel_overtime=PASS at=" + now.ToString("HH:mm:ss") +
                " schedule_key=" + key);
            Task.Run(() => _agentLogBridge.TryQueueBoundarySnapshot("OVERTIME_CANCEL"));
            CheckAfterHoursSchedule(true);
        }

        private void HandleSleepingScheduleAction()
        {
            if (_businessSchedule == null) return;
            var now = _businessSchedule.NowOperational();
            if (_businessSchedule.IsEarlyStartWindow(now))
            {
                StartRelayBeforeSix();
                return;
            }
            if (_businessSchedule.IsOvertimeSleepWindow(now))
            {
                AdjustOvertimeWhileSleeping();
            }
        }

        private void AdjustOvertimeWhileSleeping()
        {
            ExtendOvertimeOneHour();
        }

        private void ExtendOvertimeOneHour()
        {
            if (_businessSchedule == null || _leaderCoordinator == null || !HasAgentSession()) return;
            var now = _businessSchedule.NowOperational();
            if (!_businessSchedule.IsOvertimeSleepWindow(now)) return;

            // D161 v110: overtime is schedule/control-plane authority, not WMS
            // readiness. A shift may start or extend before any PickList exists.
            var key = _businessSchedule.ScheduleKey(now);
            var cutoff = _businessSchedule.NextOvertimeCutoff(now);
            var published = _leaderCoordinator.PublishOvertimeExtension(
                key, OperationalMs(now), OperationalMs(cutoff));
            _lastAfterHoursScheduleSyncAt = DateTime.MinValue;
            if (!published)
            {
                _leaderCoordinator.RequestRoleRefreshBeforeBusiness();
                _afterHoursStatus.Text = "Chưa gia hạn được · đã yêu cầu đồng bộ trạng thái ca hiện hành.";
                CheckAfterHoursSchedule(true);
                return;
            }

            PublishD173CoordinationSignal("SCHEDULE", key + "|" + OperationalMs(now) + "|EXTEND");
            _leaderCoordinator.RequestRoleRefreshBeforeBusiness();
            var untilMs = _leaderCoordinator.SharedRelayOverrideUntilMs;
            var until = untilMs > 0
                ? DateTimeOffset.FromUnixTimeMilliseconds(untilMs).ToOffset(TimeSpan.FromHours(7)).DateTime
                : _businessSchedule.ManualAdjustmentUntil(now);
            Log("AFTER_HOURS d161_extend=PASS relay_until=" + until.ToString("HH:mm") +
                " schedule_key=" + key);
            Task.Run(() => _agentLogBridge.TryQueueBoundarySnapshot("OVERTIME_D161_EXTEND"));
            CheckAfterHoursSchedule(true);
        }

        private void StartRelayBeforeSix()
        {
            if (_businessSchedule == null || _leaderCoordinator == null) return;
            var now = _businessSchedule.NowOperational();
            if (!_businessSchedule.IsEarlyStartWindow(now)) return;
            if (_businessSchedule.DefaultRelayAllowed(now)) return;

            // D161 v110: early-start schedule activation is independent of whether
            // the Confirm page currently contains a PickList.
            var until = _businessSchedule.NextRegularStart(now);
            var key = _businessSchedule.ScheduleKey(now);
            if (_leaderCoordinator.PublishEarlyStartAndClaimPrimary(key, OperationalMs(until)))
            {
                PublishD173CoordinationSignal("SCHEDULE", key + "|" + OperationalMs(until) + "|EARLY_START");
                _lastAfterHoursPromptAt = DateTime.MinValue;
                _lastAfterHoursPromptBoundaryMs = 0L;
                TopMost = false;
                _leaderCoordinator.RequestRoleRefreshBeforeBusiness();
                Log("AFTER_HOURS early_start=PASS relay_until=" + until.ToString("HH:mm") + " schedule_key=" + key);
                CheckAfterHoursSchedule(true);
            }
            else
            {
                _afterHoursStatus.Text = "Chưa khởi động được relay sớm · kiểm tra kết nối đồng bộ ca.";
            }
        }

        // E140: 05:00 SKU HA-only window: process remains off-shift for PDA
        // confirms, overtime controls and presence/business mutations.
        // Only the existing HA role/lease may be used by the D167 SKU Worker.
        private bool D173E140SkuOnlyWakeAllowed()
        {
            if (_businessSchedule == null || !HasAgentSession() ||
                !_supraBrowserReady || _supraBrowser == null ||
                !_supraBrowser.IsAgentOwnedMode() || IsBusinessAllowed())
                return false;
            var now = _businessSchedule.NowOperational().TimeOfDay;
            return now >= AgentBusinessSchedule.OvertimeCutoff &&
                   now < AgentBusinessSchedule.RegularStart;
        }

        private void D173E140AutoWakeForFiveAmSku(DateTime now)
        {
            var coordinator = _leaderCoordinator;
            if (coordinator == null || !D173E140SkuOnlyWakeAllowed()) return;
            var day = now.ToString("yyyyMMdd");
            if (coordinator.IsLeader)
            {
                // HA generation and current primary lease are independently
                // reverified by every SKU reservation on the Worker.
                _d173E140SkuEarlyWakeCompletedDay = day;
                return;
            }
            if (string.Equals(_d173E140SkuEarlyWakeCompletedDay, day, StringComparison.Ordinal) ||
                DateTime.UtcNow < _d173E140SkuEarlyWakeRetryUtc)
                return;
            _d173E140SkuEarlyWakeRetryUtc = DateTime.UtcNow.AddMinutes(5);
            // Existing coordinator uses one immediate role refresh request,
            // no early-start schedule override and NO relay business wake.
            coordinator.RequestRoleRefreshBeforeBusiness();
            Log("D173_E140 SKU_WAKE result=HA_REFRESH_REQUESTED" +
                " relay_still_sleeping=true no_schedule_override=true");
        }

        // Modeless decision never blocks a WMS Confirm transaction or HA timer.
        private void ShowD173ShiftDecision(DateTime boundary)
        {
            var boundaryMs = OperationalMs(boundary);
            if (_lastAfterHoursPromptBoundaryMs == boundaryMs) return;
            _lastAfterHoursPromptBoundaryMs = boundaryMs;
            _lastAfterHoursPromptAt = _businessSchedule.NowOperational();
            if (_d173ShiftNotice != null && !_d173ShiftNotice.IsDisposed) _d173ShiftNotice.Close();
            var notice = new Form {
                Text = "Xác nhận kế hoạch tăng ca",
                Width = 420, Height = 195, StartPosition = FormStartPosition.CenterScreen,
                FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false,
                MinimizeBox = false, TopMost = true, ShowInTaskbar = true
            };
            var prompt = new Label {
                Left = 18, Top = 18, Width = 375, Height = 66,
                Text = "Ca sẽ kết thúc lúc " + boundary.ToString("HH:mm") +
                    ".\nCó tiếp tục tăng ca không? Không trả lời: tự OFF đúng hạn."
            };
            var no = new Button { Text = "Không tăng ca", Left = 24, Top = 100, Width = 165, Height = 34 };
            var yes = new Button { Text = "Có tăng ca", Left = 211, Top = 100, Width = 165, Height = 34 };
            no.Click += (sender, args) => {
                SetAfterHoursDecision(AfterHoursDecision.STOP);
                if (!notice.IsDisposed && _leaderCoordinator.HasScheduleDecision(_businessSchedule.ScheduleKey(_businessSchedule.NowOperational()), boundaryMs))
                    notice.Close();
            };
            yes.Click += (sender, args) => {
                SetAfterHoursDecision(AfterHoursDecision.CONTINUE);
                if (!notice.IsDisposed && _leaderCoordinator.HasScheduleDecision(_businessSchedule.ScheduleKey(_businessSchedule.NowOperational()), boundaryMs))
                    notice.Close();
            };
            notice.Controls.Add(prompt);
            notice.Controls.Add(no);
            notice.Controls.Add(yes);
            notice.FormClosed += (sender, args) => {
                if (ReferenceEquals(_d173ShiftNotice, notice)) _d173ShiftNotice = null;
            };
            _d173ShiftNotice = notice;
            // Standalone modeless notification remains visible even when the Agent
            // main form is minimized to tray; no WMS/Confirm interruption.
            notice.Show();
            notice.Activate();
            Log("AFTER_HOURS d173_e111_prompt=SHOW_ONCE boundary=" + boundary.ToString("HH:mm"));
        }

        private void CloseD173ShiftDecision()
        {
            if (_d173ShiftNotice == null || _d173ShiftNotice.IsDisposed) return;
            _d173ShiftNotice.Close();
            _d173ShiftNotice = null;
        }

        // D129: shared schedule is propagated by the existing role/lease coordinator.
        // The one-second UI timer must never add a parallel Firestore schedule-read loop.
        private void CheckAfterHoursSchedule(bool forcePrompt = false)
        {
            TickD157SessionHealth();
            QueueD128BrowserStateRefresh();
            if (_businessSchedule == null) return;

            var now = _businessSchedule.NowOperational();
            var nowMs = OperationalMs(now);
            var defaultAllowed = _businessSchedule.DefaultRelayAllowed(now);
            var coordinator = _leaderCoordinator;
            if (coordinator != null && HasAgentSession() && forcePrompt)
                coordinator.RequestRoleRefreshBeforeBusiness();

            var relayAllowed = IsBusinessAllowed();
            // Passive UI timer already runs in tray: at 05:00 attempt one
            // scoped wake, with 5-minute bounded retries only if WMS is ready.
            D173E140AutoWakeForFiveAmSku(now);
            if (!_lastRelayAllowed.HasValue || _lastRelayAllowed.Value != relayAllowed)
            {
                _lastRelayAllowed = relayAllowed;
                if (coordinator != null) coordinator.RequestRoleRefreshBeforeBusiness();
                Log("RELAY SCHEDULE state=" + (relayAllowed ? "ACTIVE" : "SLEEP") +
                    " at=" + now.ToString("HH:mm:ss"));
            }

            var key = _businessSchedule.ScheduleKey(now);
            var sharedUntilMs = coordinator == null ? 0L : coordinator.SharedRelayOverrideUntilMs;
            var sharedUntil = sharedUntilMs > nowMs
                ? DateTimeOffset.FromUnixTimeMilliseconds(sharedUntilMs).ToOffset(TimeSpan.FromHours(7)).DateTime
                : DateTime.MinValue;
            DateTime promptBoundary;
            if (coordinator != null && HasAgentSession() &&
                _businessSchedule.TryGetPromptBoundary(now, sharedUntil, out promptBoundary) &&
                !coordinator.HasScheduleDecision(key, OperationalMs(promptBoundary)))
                ShowD173ShiftDecision(promptBoundary);
            else
                CloseD173ShiftDecision();

            var activeOverride = !defaultAllowed && relayAllowed && coordinator != null &&
                                 coordinator.SharedRelayOverrideAllows(key, nowMs);
            var frozenOutsideRegular = !defaultAllowed && !relayAllowed;
            var earlyStartWindow = frozenOutsideRegular && _businessSchedule.IsEarlyStartWindow(now);
            var overtimeSleepWindow = frozenOutsideRegular && _businessSchedule.IsOvertimeSleepWindow(now);

            _afterHoursStop.Visible = false;
            _afterHoursContinue.Visible = activeOverride || overtimeSleepWindow;
            _afterHoursContinue.Text = "Gia hạn +1 giờ";
            _afterHoursCancel.Visible = activeOverride;
            _afterHoursCancel.Text = "Kết thúc tăng ca";
            _afterHoursEarlyStart.Visible = earlyStartWindow;
            _afterHoursEarlyStart.Text = "Bật sớm trước 05:45";
            ApplyAfterHoursAgentLayout(frozenOutsideRegular || activeOverride);

            if (activeOverride)
            {
                _afterHoursPanel.BackColor = Color.FromArgb(255, 247, 226);
                _afterHoursStatus.ForeColor = Color.FromArgb(111, 78, 15);
                var untilMs = coordinator.SharedRelayOverrideUntilMs;
                var until = DateTimeOffset.FromUnixTimeMilliseconds(untilMs)
                    .ToOffset(TimeSpan.FromHours(7)).DateTime;
                var remainingMs = Math.Max(0L, untilMs - nowMs);
                if (remainingMs <= 15L * 60L * 1000L)
                {
                    _afterHoursStatus.Text =
                        "Cảnh báo: Agent sẽ quay lại trạng thái ngủ lúc " + until.ToString("HH:mm") +
                        ". Gia hạn +1 giờ nếu vẫn tiếp tục tăng ca.";
                    if (_d161LastOvertimeWarningUntilMs != untilMs)
                    {
                        _d161LastOvertimeWarningUntilMs = untilMs;
                        try
                        {
                            if (!Visible || WindowState == FormWindowState.Minimized) RestoreFromTray();
                            ShowInTaskbar = true;
                            Show();
                            Activate();
                            _afterHoursPanel.BringToFront();
                        }
                        catch { }
                        Log("AFTER_HOURS d161_t15_warning=SHOW_ONCE until=" + until.ToString("HH:mm"));
                    }
                }
                else
                {
                    _afterHoursStatus.Text =
                        "Đang tăng ca · áp dụng toàn hệ thống đến " + until.ToString("HH:mm") +
                        ". App/PDA và Web dùng cùng trạng thái.";
                }
                return;
            }

            _d161LastOvertimeWarningUntilMs = 0L;
            // E174: the 1s passive schedule check must not repeatedly
            // issue Z-order updates while other windows or menus have focus.
            if (TopMost) TopMost = false;
            if (overtimeSleepWindow)
            {
                _afterHoursPanel.BackColor = Color.FromArgb(185, 28, 28);
                _afterHoursStatus.ForeColor = Color.White;
                _afterHoursStatus.Text =
                    "Relay đang ngủ · không có gia hạn hiện hành. Xác nhận tăng ca thêm 1 giờ để hoạt động tiếp.";

                var anchorDate = now.TimeOfDay < AgentBusinessSchedule.OvertimeCutoff
                    ? now.Date.AddDays(-1)
                    : now.Date;
                var sleepBoundaryMs = OperationalMs(anchorDate.Add(AgentBusinessSchedule.RegularEnd));
                if (_d161LastSleepForegroundBoundaryMs != sleepBoundaryMs)
                {
                    _d161LastSleepForegroundBoundaryMs = sleepBoundaryMs;
                    try
                    {
                        if (!Visible || WindowState == FormWindowState.Minimized) RestoreFromTray();
                        ShowInTaskbar = true;
                        Show();
                        Activate();
                        _afterHoursPanel.BringToFront();
                    }
                    catch { }
                    Log("AFTER_HOURS d161_sleep=SHOW_ONCE boundary=22:15");
                }
                return;
            }

            if (earlyStartWindow)
            {
                _afterHoursPanel.BackColor = Color.FromArgb(185, 28, 28);
                _afterHoursStatus.ForeColor = Color.White;
                _afterHoursStatus.Text = "Relay PDA đang ngủ · có thể bật sớm từ 05:00 đến 05:45.";
                return;
            }

            _afterHoursPanel.BackColor = Color.FromArgb(255, 247, 226);
            _afterHoursStatus.ForeColor = Color.FromArgb(111, 78, 15);
            _afterHoursStatus.Text = relayAllowed
                ? "Replay PDA hoạt động theo khung kỹ thuật 05:45–22:15."
                : _businessSchedule.StatusText(now);
        }

        private void StartAgentBrowserDownload()
        {
            var status = AgentBrowserBundle.SnapshotStatus();
            if (status.Ready)
            {
                RefreshBrowserBundleUi();
                return;
            }

            _browserBundleDownload.Enabled = false;
            _browserBundleStatus.Text = "Đang chuẩn bị tải trình duyệt Agent...";
            AgentBrowserBundle.EnsureBackground(message => Log(message));
            RefreshBrowserBundleUi();
        }

        private void RefreshBrowserBundleUi()
        {
            if (_browserBundleStatus == null || _browserBundleProgress == null || _browserBundleDownload == null) return;
            var status = AgentBrowserBundle.SnapshotStatus();
            var value = Math.Max(0, Math.Min(100, status.Percent));
            if (_browserBundleProgress.Value != value) _browserBundleProgress.Value = value;

            if (status.Ready)
            {
                _browserBundleDownload.Text = "Tải Web Agent";
                _browserBundleDownload.Enabled = false;
                _wmsCapture.Enabled = HasAgentSession();
                _browserBundleStatus.ForeColor = Color.FromArgb(42, 126, 82);
                _browserBundleStatus.Text = "Web Agent đang khả dụng" +
                    (string.IsNullOrWhiteSpace(status.Version) ? "" : " · WebView2 Fixed " + status.Version);
                return;
            }

            if (status.Downloading)
            {
                _browserBundleDownload.Text = "Đang tải...";
                _browserBundleDownload.Enabled = false;
                _wmsCapture.Enabled = false;
                _browserBundleStatus.ForeColor = Color.FromArgb(71, 85, 105);
                _browserBundleStatus.Text = "Đang tải trình duyệt Agent · " + value + "%" +
                    (string.IsNullOrWhiteSpace(status.Version) ? "" : " · " + status.Version);
                return;
            }

            _browserBundleDownload.Text = "Tải Web Agent";
            _browserBundleDownload.Enabled = HasAgentSession();
            _wmsCapture.Enabled = false;
            _browserBundleStatus.ForeColor = Color.FromArgb(88, 104, 115);
            _browserBundleStatus.Text = string.IsNullOrWhiteSpace(status.Detail)
                ? "Trình duyệt Agent: chưa tải"
                : status.Detail;
        }

        private void QueueAgentDataStorageRefresh(bool force = false)
        {
            var now = DateTime.UtcNow;
            if (!force && _lastAgentDataSizeRefreshUtc != DateTime.MinValue &&
                now - _lastAgentDataSizeRefreshUtc < TimeSpan.FromMinutes(1))
                return;
            if (Interlocked.CompareExchange(ref _agentDataSizeRefreshRunning, 1, 0) != 0) return;

            _lastAgentDataSizeRefreshUtc = now;
            Task.Run(() =>
            {
                try
                {
                    var browserRoot = AgentBrowserBundle.BrowserDataRoot;
                    var profileRoot = Path.Combine(browserRoot, "webview2-fixed-profile");
                    var activeBundleRoot = ResolveActiveBrowserBundleRoot(browserRoot);

                    var runtimeBytes = DirectorySizeBestEffort(activeBundleRoot);
                    var profileBytes = DirectorySizeBestEffort(profileRoot);
                    var browserBytes = DirectorySizeBestEffort(browserRoot);

                    var legacyRoot = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "Agent Auto Confirm Pick Pack");
                    var legacyBytes = DirectorySizeBestEffort(legacyRoot);

                    var browserOtherBytes = Math.Max(0L, browserBytes - runtimeBytes - profileBytes);
                    var otherBytes = Math.Max(0L, legacyBytes + browserOtherBytes);
                    var total = Math.Max(0L, browserBytes) + Math.Max(0L, legacyBytes);

                    Ui(() =>
                    {
                        _agentDataStorageStatus.Text =
                            "Runtime cài " + FormatBytes(runtimeBytes) +
                            " · Profile/cache " + FormatBytes(profileBytes) +
                            " · Khác " + FormatBytes(otherBytes) +
                            " · Tổng " + FormatBytes(total);
                    });
                }
                catch
                {
                    Ui(() => _agentDataStorageStatus.Text = "Dữ liệu Agent: chưa đọc được");
                }
                finally
                {
                    Interlocked.Exchange(ref _agentDataSizeRefreshRunning, 0);
                }
            });
        }

        private static string ResolveActiveBrowserBundleRoot(string browserRoot)
        {
            try
            {
                var marker = Path.Combine(browserRoot, "active.txt");
                if (!File.Exists(marker)) return "";
                var folder = File.ReadAllText(marker).Trim();
                if (!Regex.IsMatch(folder, "^[0-9A-Za-z._-]{1,96}$")) return "";
                var full = Path.Combine(browserRoot, folder);
                return Directory.Exists(full) ? full : "";
            }
            catch
            {
                return "";
            }
        }

        private static long DirectorySizeBestEffort(string root)
        {
            long total = 0;
            try
            {
                if (!Directory.Exists(root)) return 0;
                foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
                {
                    try { total += new FileInfo(file).Length; } catch { }
                }
            }
            catch { }
            return total;
        }

        private static string FormatBytes(long bytes)
        {
            var value = Math.Max(0L, bytes);
            if (value >= 1024L * 1024L * 1024L)
                return (value / (1024d * 1024d * 1024d)).ToString("0.00") + " GB";
            if (value >= 1024L * 1024L)
                return (value / (1024d * 1024d)).ToString("0.0") + " MB";
            if (value >= 1024L)
                return (value / 1024d).ToString("0.0") + " KB";
            return value + " B";
        }

        private void OpenAgentDataFolder()
        {
            try
            {
                var root = AgentBrowserBundle.BrowserDataRoot;
                Directory.CreateDirectory(root);
                Process.Start("explorer.exe", "\"" + root + "\"");
            }
            catch (Exception ex)
            {
                Log("AGENT_DATA open_folder=FAIL type=" + ex.GetType().Name +
                    " detail=" + AgentDiagnostics.Sanitize(ex.Message));
            }
        }

        private void ChooseAndMoveAgentBrowserData()
        {
            if (Interlocked.CompareExchange(ref _browserStorageMigrationRunning, 1, 0) != 0)
            {
                MessageBox.Show(
                    "Agent đang di chuyển dữ liệu Web. Hãy hoàn tất thao tác hiện tại trước.",
                    "Dữ liệu Web Agent",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                return;
            }

            try
            {
                using (var dialog = new FolderBrowserDialog())
                {
                    dialog.Description = "Chọn thư mục trên ổ đĩa nội bộ để lưu Web Agent.";
                    dialog.SelectedPath = AgentBrowserStorage.CurrentRoot;
                    if (dialog.ShowDialog(this) != DialogResult.OK) return;

                    var target = AgentBrowserStorage.ResolveTargetRoot(dialog.SelectedPath);
                    var source = AgentBrowserStorage.CurrentRoot;
                    if (string.Equals(
                        Path.GetFullPath(source).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                        Path.GetFullPath(target).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar),
                        StringComparison.OrdinalIgnoreCase))
                    {
                        MessageBox.Show("Đây đang là nơi lưu Web Agent hiện tại.", "Dữ liệu Web Agent",
                            MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return;
                    }

                    if (MessageBox.Show(
                        "Agent sẽ tạm dừng xác nhận PickList, đóng Web Confirm nếu đang chạy, " +
                        "sao chép và kiểm tra toàn bộ runtime/profile/cache sang:\n\n" + target +
                        "\n\nSau khi kiểm tra thành công, Agent sẽ mở lại Web tự động. Tiếp tục?",
                        "Đổi nơi lưu Web Agent",
                        MessageBoxButtons.YesNo,
                        MessageBoxIcon.Question) != DialogResult.Yes)
                        return;

                    var wasActive = _supraBrowser != null && _supraBrowser.HasActiveBrowser();
                    var wasDesktop = wasActive && _supraBrowser.IsDesktopSelected();
                    var wasHidden = wasActive && _supraBrowserHidden;

                    Ui(() =>
                    {
                        _moveAgentDataFolder.Enabled = false;
                        _openAgentDataFolder.Enabled = false;
                        _agentDataStorageStatus.Text = "Đang di chuyển dữ liệu Web...";
                    });
                    ReconcileOperationalReadiness();

                    if (wasActive)
                    {
                        _supraBrowser.StopManagedBrowser();
                        _supraBrowserReady = false;
                        _supraBrowserHidden = false;
                        _supraBrowserState = "NOT_OPEN";
                    }

                    AgentBrowserStorage.MigrationResult migration = null;
                    try
                    {
                        migration = AgentBrowserStorage.MigrateClosedBrowserData(dialog.SelectedPath);
                        if (migration.Changed && wasActive)
                        {
                            var state = wasDesktop
                                ? _supraBrowser.OpenOrShowDesktop()
                                : _supraBrowser.OpenAgentBackground();
                            _supraBrowserReady = state.Ready;
                            _supraBrowserHidden = state.Hidden;
                            _supraBrowserState = state.State ?? "LOADING";
                            if (wasHidden && !_supraBrowserHidden) _supraBrowser.Hide();
                        }

                        if (migration.Changed) AgentBrowserStorage.FinalizeMigration(migration);
                        QueueAgentDataStorageRefresh(true);
                        RefreshBrowserBundleUi();
                        ReconcileOperationalReadiness();
                        Log("AGENT_DATA storage_move=PASS source=" +
                            AgentDiagnostics.Sanitize(migration.SourceRoot) +
                            " target=" + AgentDiagnostics.Sanitize(migration.TargetRoot) +
                            " files=" + migration.Files +
                            " bytes=" + migration.Bytes);
                        MessageBox.Show(
                            "Đã chuyển nơi lưu Web Agent và kiểm tra thành công.\n\n" +
                            AgentBrowserStorage.CurrentRoot,
                            "Dữ liệu Web Agent",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Information);
                    }
                    catch (Exception moveError)
                    {
                        try
                        {
                            if (_supraBrowser != null && _supraBrowser.HasActiveBrowser())
                                _supraBrowser.StopManagedBrowser();
                        }
                        catch { }

                        if (migration != null)
                        {
                            try { AgentBrowserStorage.RollbackMigration(migration); } catch { }
                        }

                        if (wasActive)
                        {
                            try
                            {
                                var restored = wasDesktop
                                    ? _supraBrowser.OpenOrShowDesktop()
                                    : _supraBrowser.OpenAgentBackground();
                                _supraBrowserReady = restored.Ready;
                                _supraBrowserHidden = restored.Hidden;
                                _supraBrowserState = restored.State ?? "LOADING";
                                if (wasHidden && !_supraBrowserHidden) _supraBrowser.Hide();
                            }
                            catch (Exception reopenError)
                            {
                                Log("AGENT_DATA storage_move_rollback_reopen=FAIL type=" +
                                    reopenError.GetType().Name + " detail=" + SafeMessage(reopenError));
                            }
                        }

                        QueueAgentDataStorageRefresh(true);
                        RefreshBrowserBundleUi();
                        ReconcileOperationalReadiness();
                        Log("AGENT_DATA storage_move=FAIL type=" + moveError.GetType().Name +
                            " detail=" + SafeMessage(moveError));
                        MessageBox.Show(
                            "Không chuyển được dữ liệu Web Agent. Agent đã giữ/khôi phục nơi lưu cũ.\n\n" +
                            SafeMessage(moveError),
                            "Dữ liệu Web Agent",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Error);
                    }
                }
            }
            finally
            {
                Interlocked.Exchange(ref _browserStorageMigrationRunning, 0);
                Ui(() =>
                {
                    _moveAgentDataFolder.Enabled = HasAgentSession();
                    _openAgentDataFolder.Enabled = true;
                });
                ReconcileOperationalReadiness();
            }
        }

        private static Panel NewCard(int left, int top, int width, int height)
        {
            var panel = new D173BufferedCardPanel
            {
                Left = left,
                Top = top,
                Width = width,
                Height = height,
                BackColor = Color.White,
                BorderStyle = BorderStyle.None,
                Tag = "D173Sample2Card"
            };
            panel.Paint += (sender, args) =>
            {
                var dark = panel.BackColor.GetBrightness() < 0.4f;
                var border = D173Sample2Colors(dark).Border;
                var rect = panel.ClientRectangle;
                if (rect.Width <= 1 || rect.Height <= 1) return;
                rect.Width--; rect.Height--;
                using (var pen = new Pen(border))
                    args.Graphics.DrawRectangle(pen, rect);
            };
            return panel;
        }


        private bool InteractiveTextEntryActive()
        {
            if (Interlocked.CompareExchange(ref _interactiveInputGuardDepth, 0, 0) > 0) return true;
            return (_username != null && _username.Focused) ||
                   (_password != null && _password.Focused) ||
                   (_manualPicklistQuery != null && _manualPicklistQuery.Focused) ||
                   (_pickerSearch != null && _pickerSearch.Focused);
        }

        private DialogResult ShowProtectedInputDialog(Form dialog)
        {
            var afterHoursWasEnabled = _afterHoursTimer.Enabled;
            var opsWasEnabled = _d119OpsTimer.Enabled;
            Interlocked.Increment(ref _interactiveInputGuardDepth);
            if (afterHoursWasEnabled) _afterHoursTimer.Stop();
            if (opsWasEnabled) _d119OpsTimer.Stop();
            try
            {
                return dialog.ShowDialog(this);
            }
            finally
            {
                Interlocked.Decrement(ref _interactiveInputGuardDepth);
                if (afterHoursWasEnabled) _afterHoursTimer.Start();
                if (opsWasEnabled) _d119OpsTimer.Start();
                BeginInvoke(new Action(() =>
                {
                    CheckAfterHoursSchedule();
                    RefreshD119OperationalViews(false);
                }));
            }
        }

        private void RequestProtectedExit()
        {
            AgentSession session = null;
            try { session = SnapshotSession(); } catch { }

            if (session == null || string.IsNullOrWhiteSpace(session.AppUserId))
            {
                AgentRuntimeGuard.MarkPlannedExit();
                _allowExit = true;
                Close();
                return;
            }

            if (!VerifyCurrentAgentPasswordForAction(
                    "Tắt SUPRA Inventory Agent",
                    "Nhập mật khẩu xác nhận để tắt Agent. admin/tamnv2 dùng mã một lần hoặc mật khẩu khẩn cấp; VPS dùng mã email hoặc mã xác thực theo thời gian.",
                    "Tắt Agent",
                    "Mật khẩu xác nhận không đúng. Agent vẫn tiếp tục chạy."))
                return;

            AgentDiagnostics.Write("AGENT EXIT authorized admin=" + session.AppUserId + " method=d165_current_auth_proof");
            AgentRuntimeGuard.MarkPlannedExit();
            _allowExit = true;
            Close();
        }

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, int wParam, int lParam);

        private void BeginMainWindowDrag(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left || WindowState != FormWindowState.Normal) return;
            try
            {
                ReleaseCapture();
                SendMessage(Handle, 0x00A1, 0x0002, 0);
            }
            catch { }
        }

        private void ListenForSecondLaunch()
        {
            try
            {
                while (!IsDisposed && _instanceActivateEvent != null)
                {
                    _instanceActivateEvent.WaitOne();
                    if (IsDisposed) return;
                    BeginInvoke(new Action(() =>
                    {
                        RestoreFromTray();
                        _tray.ShowBalloonTip(1200, "Agent Auto Confirm Pick Pack", "Agent đã chạy sẵn. Đã mở cửa sổ hiện tại.", ToolTipIcon.Info);
                    }));
                }
            }
            catch (ObjectDisposedException) { }
            catch (Exception ex)
            {
                AgentDiagnostics.Write("SINGLE_INSTANCE listener failed type=" + ex.GetType().Name);
            }
        }

        // E047: the operating window can only be maximized or hidden in tray.
        private bool _d173MaximizeLock;
        private int _d173E165MainHwndGeneration;

        // E165: observe native HWND recreation without logging handles or WMS state.
        // Reparented Host13 WebView2 must survive hide/restore of the main Agent form.
        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            var generation = Interlocked.Increment(ref _d173E165MainHwndGeneration);
            try { AgentDiagnostics.Write("D173_E165 HWND event=CREATED generation=" + generation +
                " recreating=" + (RecreatingHandle ? "1" : "0")); } catch { }
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            try { AgentDiagnostics.Write("D173_E165 HWND event=DESTROYED generation=" +
                _d173E165MainHwndGeneration + " recreating=" + (RecreatingHandle ? "1" : "0")); } catch { }
            base.OnHandleDestroyed(e);
        }

        protected override void WndProc(ref Message message)
        {
            if (_d173MaximizeLock && message.Msg == 0x0112)
            {
                var command = (int)(message.WParam.ToInt64() & 0xFFF0);
                if (command == 0xF020) // SC_MINIMIZE: hide before WinForms minimizes the embedded WebView2 parent.
                {
                    MinimizeToTray();
                    return;
                }
                if (command == 0xF120 || command == 0xF010 || command == 0xF000)
                    return; // Restore, Move, Size
            }
            if (_d173MaximizeLock &&
                (message.Msg == 0x00A3 ||
                 (message.Msg == 0x00A1 && message.WParam.ToInt64() == 2)))
                return; // title double-click/drag may not restore
            var remoteDisplayChanged = message.Msg == 0x007E || // WM_DISPLAYCHANGE
                message.Msg == 0x02E0 || // WM_DPICHANGED
                message.Msg == 0x001A;   // WM_SETTINGCHANGE (RDP scaling)
            base.WndProc(ref message);
            if (remoteDisplayChanged && !IsDisposed && IsHandleCreated)
                ScheduleAutoSizeAfterForegroundRestore();
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (!_d173MaximizeLock || IsDisposed || !IsHandleCreated || !Visible) return;
            if (WindowState == FormWindowState.Normal)
                BeginInvoke(new Action(() => { if (!IsDisposed && Visible) ApplyWorkingAreaMaximum(); }));
            else if (WindowState == FormWindowState.Minimized)
                BeginInvoke(new Action(() => { if (!IsDisposed && Visible) MinimizeToTray(); }));
        }

        private void ApplyWorkingAreaMaximum()
        {
            try
            {
                var screen = Screen.FromControl(this);
                MaximizedBounds = screen.WorkingArea;
            }
            catch { }
            WindowState = FormWindowState.Maximized;
        }

        private void MinimizeToTray()
        {
            Log("D173_E159 TRAY event=HIDE browser_alive=" +
                (_supraBrowser != null && _supraBrowser.HasActiveBrowser() ? "1" : "0") +
                " navigation=NONE");
            _trayMonitorTimer.Stop();
            SetD128ResourceMonitoringPaused();
            // E165: ShowInTaskbar setter recreates a WinForms top-level handle.
            // Never toggle it: Host13's WebView2 HWND is a child of this HWND.
            // Hide() removes the taskbar tile without tearing down the parent HWND.
            var parentEpoch = _d173E165MainHwndGeneration;
            Hide();
            if (WindowState == FormWindowState.Minimized)
                WindowState = FormWindowState.Maximized;
            Log("D173_E165 TRAY hwnd_preserved=" +
                (IsHandleCreated && _d173E165MainHwndGeneration == parentEpoch ? "PASS" : "FAIL") +
                " host_snapshot=" + (_supraBrowser == null ? "host=NONE" : _supraBrowser.HostDiagnosticSnapshot()));
            Log("D173_E161 TRAY event=HIDDEN " +
                (_supraBrowser == null ? "host=NONE" : _supraBrowser.HostDiagnosticSnapshot()) +
                " navigation=NONE");
        }

        private void RestoreFromTray()
        {
            Log("D173_E159 TRAY event=RESTORE browser_alive=" +
                (_supraBrowser != null && _supraBrowser.HasActiveBrowser() ? "1" : "0") +
                " navigation=NONE");
            // Presentation-only restore: do not toggle ShowInTaskbar,
            // recreate the parent HWND or re-navigate the authenticated WMS tab.
            var parentEpoch = _d173E165MainHwndGeneration;
            Show();
            ApplyWorkingAreaMaximum();
            Activate();
            ScheduleAutoSizeAfterForegroundRestore();
            _trayMonitorTimer.Start();
            UpdateTrayMonitor();
            QueueNetworkStatusRefresh();
            Log("D173_E165 TRAY hwnd_preserved=" +
                (IsHandleCreated && _d173E165MainHwndGeneration == parentEpoch ? "PASS" : "FAIL") +
                " host_snapshot=" + (_supraBrowser == null ? "host=NONE" : _supraBrowser.HostDiagnosticSnapshot()));
            Log("D173_E161 TRAY event=VISIBLE " +
                (_supraBrowser == null ? "host=NONE" : _supraBrowser.HostDiagnosticSnapshot()) +
                " navigation=NONE");
        }

        private void QueueNetworkStatusRefresh()
        {
            if (!Visible || Interlocked.CompareExchange(ref _networkStatusRefreshRunning, 1L, 0L) != 0L) return;
            Task.Run(() =>
            {
                try
                {
                    var ssid = GetSsid();
                    Ui(() =>
                    {
                        _currentWifiName = string.IsNullOrWhiteSpace(ssid) ? "không xác định" : ssid;
                        _network.Text = "Wi-Fi: " + _currentWifiName;
                        UpdateD129AgentHeader();
                        D173E159ApplyOfficeCapabilityUi();
                    });
                }
                finally
                {
                    Interlocked.Exchange(ref _networkStatusRefreshRunning, 0L);
                }
            });
        }

        // Office blocks the direct update channel; do not disable WMS
        // confirmation or Firebase, which have their own reachability checks.
        private readonly ToolTip _d173E182CapabilityTip = new ToolTip();
        private void D173E159ApplyOfficeCapabilityUi()
        {
            if (InvokeRequired) { Ui(D173E159ApplyOfficeCapabilityUi); return; }
            // A cached classification is only a hint. Do not block update before
            // authentication or before a real Worker probe has completed.
            var verifiedBlocked = _d173E175ClassificationVerified && !_d173E175WorkerVerified;
            _manualUpdate.Enabled = !verifiedBlocked && !_updateCheckRunning;
            if (_d167SkuPage != null && _d167SkuPage.IsHandleCreated && verifiedBlocked &&
                ReferenceEquals(_mainTabs.SelectedTab, _d167SkuPage))
                _mainTabs.SelectedTab = _overviewPage;
            _d167SkuPage.Enabled = !verifiedBlocked;
            var reason = verifiedBlocked ?
                "Cloudflare không truy cập được; chức năng này tạm thời không khả dụng." : "";
            _d173E182CapabilityTip.SetToolTip(_manualUpdate, reason);
            _d173E182CapabilityTip.SetToolTip(_d167SkuPage, reason);
            RefreshD173E038SidebarSelection();
            _manualUpdate.Text = verifiedBlocked ? "Cập nhật (cần mạng)" :
                _updateCheckRunning ? "Đang kiểm tra..." : "Cập nhật";
        }

        private void QueueWatchdogRefresh()
        {
            if (!HasAgentSession() || Interlocked.CompareExchange(ref _watchdogRefreshRunning, 1L, 0L) != 0L) return;
            Task.Run(() =>
            {
                try { AgentRuntimeGuard.EnsureWatchdog(); }
                catch (Exception ex) { AgentDiagnostics.Write("RUNTIME_GUARD refresh=FAIL type=" + ex.GetType().Name); }
                finally { Interlocked.Exchange(ref _watchdogRefreshRunning, 0L); }
            });
        }

        private DateTime _d173LastOwnedWindowAuditUtc = DateTime.MinValue;
        private void UpdateTrayMonitor()
        {
            // E119 diagnostic only: sample local process windows on an existing timer.
            // No Firestore/Cloudflare polling, no window hiding or title capture.
            if (DateTime.UtcNow - _d173LastOwnedWindowAuditUtc >= TimeSpan.FromMinutes(2))
            {
                _d173LastOwnedWindowAuditUtc = DateTime.UtcNow;
                Task.Run(() => D173E123WindowAudit.CaptureOwnedWindows(AgentDiagnostics.Write));
            }
            if (!Visible) return;
            if (Interlocked.CompareExchange(ref _trayMonitorRefreshRunning, 1L, 0L) != 0L) return;

            // D128: resource sampling is visible-window only. Background operation keeps
            // business/readiness logic alive but does not read PerformanceCounter or
            // managed browser process CPU/RAM.
            Task.Run(() =>
            {
                try
                {
                    var metrics = _systemMonitor.Sample();
                    BrowserResourceSnapshot browser = null;
                    try { browser = _supraBrowser == null ? null : _supraBrowser.SampleResourceUsage(); } catch { }
                    Ui(() => ApplyTrayMonitor(metrics, browser));
                }
                catch
                {
                    Ui(ApplyTrayMonitorUnavailable);
                }
                finally
                {
                    Interlocked.Exchange(ref _trayMonitorRefreshRunning, 0L);
                }
            });
        }

        private void ApplyTrayMonitor(SystemMetrics metrics, BrowserResourceSnapshot browser)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<SystemMetrics, BrowserResourceSnapshot>(ApplyTrayMonitor), metrics, browser);
                return;
            }
            try
            {
                _tray.Text = "Agent Auto Confirm Pick Pack";
                _lastD130AgentMetrics = metrics;
                _lastD130BrowserMetrics = browser;
                _lastD130ResourceSampleUtc = DateTime.UtcNow;
                ApplyD128ResourceMetrics(metrics, browser);
                ApplyD173DesktopMetrics(metrics);

                var online = _leaderCoordinator == null
                    ? (_listenCts != null ? 1 : (HasReadyConfirmBrowser() ? 1 : 0))
                    : _leaderCoordinator.OnlineAgentCount;
                var state = _leaderCoordinator == null
                    ? (_listenCts != null ? "FIRESTORE" : "CHƯA PHỐI HỢP")
                    : (!_leaderCoordinator.IsTransportHealthy
                        ? "FIRESTORE OFFLINE"
                        : (_leaderCoordinator.IsLeader ? "PRIMARY"
                            : (_leaderCoordinator.IsStandby ? "STANDBY" : "FROZEN")));

                var primaryCount = _leaderCoordinator == null ? 0 : _leaderCoordinator.OnlinePrimaryCount;
                var standbyCount = _leaderCoordinator == null ? 0 : _leaderCoordinator.OnlineStandbyCount;
                var frozenCount = _leaderCoordinator == null ? 0 : _leaderCoordinator.OnlineFrozenCount;
                _agentFleetStatus.Text =
                    "Cụm Agent: " + online +
                    " online · PRIMARY " + primaryCount +
                    " · STANDBY " + standbyCount +
                    " · FROZEN " + frozenCount +
                    " · Máy này: " + state;
                _agentSystemInfo.Text = state;
                UpdateAgentFleetGrid(_leaderCoordinator == null ? null : _leaderCoordinator.OnlineAgents);
                UpdateD129AgentHeader();
                UpdateD129SupraUi();

            }
            catch
            {
                ApplyTrayMonitorUnavailable();
            }
        }

        private void ApplyTrayMonitorUnavailable()
        {
            _tray.Text = "Agent Auto Confirm Pick Pack";
        }

        private void SetProbeButtonsEnabled(bool enabled)
        {
            Ui(() =>
            {
                _probeAuth.Enabled = enabled;
                _probeRtdb.Enabled = enabled;
                _probeFirestore.Enabled = enabled;
                _probeAppsScript.Enabled = enabled;
                _probeSheets.Enabled = enabled;
                _probeDrive.Enabled = enabled;
                _probeAll.Enabled = enabled;
                UpdateD129SupraUi();
            });
        }

        private volatile bool _d173E140WebLoginRequired;
        private volatile bool _d173E140WebUnavailable;

        private bool D173E140IsWebLoginRequired()
        {
            return !_apiMode && _d173E140WebLoginRequired;
        }

        private bool D173E140IsWebUnavailable()
        {
            if (_apiMode) return !ApiReady();
            return _d173E140WebUnavailable || _e278ConfirmDegraded;
        }

        private bool HasReadyConfirmBrowser()
        {
            if (_apiMode) return ApiReady();
            return HasReadyLocalConfirmBrowser();
        }

        private bool HasReadyLocalConfirmBrowser()
        {
            return _supraBrowserReady && !_e278ConfirmDegraded &&
                   Interlocked.CompareExchange(ref _browserStorageMigrationRunning, 0, 0) == 0 &&
                   Interlocked.CompareExchange(ref _e196BrowserResetRunning, 0, 0) == 0;
        }

        private bool HasOperationalReadiness()
        {
            return HasAgentSession() && HasReadyConfirmBrowser();
        }

        private void UpdateD129AgentHeader()
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action(UpdateD129AgentHeader));
                return;
            }

            if (_apiMode) RenderApiStatus();
            AgentSession session = null;
            try { session = SnapshotSession(); } catch { }
            if (session == null)
            {
                _agentCardTitle.Text = "Hệ thống Agent | Chưa đăng nhập";
                _agentCardTitle.ForeColor = D173Sample2Colors(D173IsDarkThemeActive()).Error;
                _relay.Text = "Chế độ nhận tin từ PDA: Chưa đăng nhập | Relay: " +
                    (string.IsNullOrWhiteSpace(_relayTransportState) ? "chưa có trạng thái" : _relayTransportState) +
                    " | Wi-Fi hiện tại: " + _currentWifiName;
                return;
            }

            var user = DisplayAgentUsername(session);
            _agentCardTitle.Text =
                "Hệ thống Agent | Sẵn sàng | " + user +
                " | " + AgentRoleLabel(session.Role);
            _agentCardTitle.ForeColor = D173Sample2Colors(D173IsDarkThemeActive()).Success;

            string relayMode;
            var coordinator = _leaderCoordinator;
            if (coordinator == null)
                relayMode = "Đang khởi tạo";
            else if (!coordinator.IsTransportHealthy)
                relayMode = coordinator.RoleName + " · Mất kết nối";
            else if (coordinator.IsLeader)
                relayMode = "PRIMARY · Đang nhận";
            else if (coordinator.IsNextA)
                relayMode = "NEXT_A · Dự phòng 1";
            else if (coordinator.IsNextB)
                relayMode = "NEXT_B · Dự phòng 2";
            else
                relayMode = "DEEP_HIBERNATE · Ngủ";

            var transport = string.IsNullOrWhiteSpace(_relayTransportState)
                ? "chưa có trạng thái"
                : _relayTransportState;
            _relay.Text =
                "Chế độ nhận tin từ PDA: " + relayMode +
                " | Relay: " + transport +
                " | Wi-Fi hiện tại: " + (string.IsNullOrWhiteSpace(_currentWifiName) ? "không xác định" : _currentWifiName);
        }

        private void SetRelayTransportState(string state)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<string>(SetRelayTransportState), state);
                return;
            }
            var next = (state ?? "").Trim();
            if (next.StartsWith("Relay:", StringComparison.OrdinalIgnoreCase))
                next = next.Substring("Relay:".Length).Trim();
            else if (next.StartsWith("Relay PDA", StringComparison.OrdinalIgnoreCase))
                next = next.Substring("Relay ".Length).Trim();
            _relayTransportState = string.IsNullOrWhiteSpace(next) ? "chưa có trạng thái" : next;
            UpdateD129AgentHeader();
        }

        private void UpdateD129SupraUi()
        {
            UpdateD129SupraUi(null);
        }

        private void UpdateD129SupraUi(SupraBrowserState state)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<SupraBrowserState>(UpdateD129SupraUi), state);
                return;
            }

            if (_apiMode)
            {
                RenderApi();
                UpdateD129PicklistReadinessUi();
                UpdateD150PrimaryTakeoverButton();
                return;
            }

            var authenticated = HasAgentSession();
            var active = _supraBrowser != null && _supraBrowser.HasActiveBrowser();
            var agentMode = active && _supraBrowser.IsAgentOwnedMode();
            var desktopMode = active && _supraBrowser.IsDesktopSelected();
            var mode = active ? _supraBrowser.ActiveModeLabel() : "";
            var ready = state == null ? _supraBrowserReady : state.Ready;
            var loginRequired = state != null && state.LoginMarkerDetected;
            var browserState = state == null ? _supraBrowserState : (state.State ?? _supraBrowserState);
            var hidden = state == null ? _supraBrowserHidden : state.Hidden;

            if (!authenticated || !active)
            {
                _supraCardTitle.Text = "Đăng nhập Supra | Chưa sẵn sàng";
                _supraCardTitle.ForeColor = D173Sample2Colors(D173IsDarkThemeActive()).Error;
            }
            else if (ready)
            {
                // CDP DOM readiness is not proof the embedded WebView2 painted.
                _supraCardTitle.Text = "Supra | Trang đã tải (chưa xác minh hiển thị) | " + mode;
                _supraCardTitle.ForeColor = D173Sample2Colors(D173IsDarkThemeActive()).Success;
            }
            else if (loginRequired)
            {
                _supraCardTitle.Text = "Đăng nhập Supra | Cần đăng nhập | " + mode;
                _supraCardTitle.ForeColor = D173Sample2Colors(D173IsDarkThemeActive()).Error;
            }
            else if (string.Equals(browserState, "BROWSER_ERROR", StringComparison.Ordinal) ||
                     string.Equals(browserState, "DASHBOARD_ACCESS_FAILED", StringComparison.Ordinal) ||
                     string.Equals(browserState, "CONFIRM_RETRY_EXHAUSTED", StringComparison.Ordinal))
            {
                _supraCardTitle.Text = "Đăng nhập Supra | Lỗi " + mode;
                _supraCardTitle.ForeColor = D173Sample2Colors(D173IsDarkThemeActive()).Error;
            }
            else
            {
                _supraCardTitle.Text = "Đăng nhập Supra | Đang chuẩn bị | " + mode;
                _supraCardTitle.ForeColor = D173Sample2Colors(D173IsDarkThemeActive()).Muted;
            }

            _wmsStatus.Text = active ? BrowserStateLabel(browserState) : "Chưa mở Web Confirm";
            var currentSample2 = D173Sample2Colors(D173IsDarkThemeActive());
            _wmsStatus.ForeColor = ready ? currentSample2.Success :
                (loginRequired ? (D173IsDarkThemeActive() ?
                    Color.FromArgb(255, 220, 164) : Color.FromArgb(180, 116, 30)) :
                    currentSample2.Text);
            _supraInfo.Text = active
                ? mode + (hidden ? " · đang chạy nền" : " · đang hiển thị")
                : "Chưa có Web Confirm đang chạy";

            var bundleReady = AgentBrowserBundle.SnapshotStatus().Ready;
            if (!active)
            {
                _wmsCapture.Text = "Mở Web Agent";
                _wmsDesktop.Text = "Mở Web Desktop";
                _wmsCapture.Enabled = authenticated && bundleReady;
                _wmsDesktop.Enabled = authenticated;
                _wmsLogout.Text = "Web chưa chạy";
                _wmsLogout.Enabled = false;
            }
            else if (agentMode)
            {
                _wmsCapture.Text = "Tắt Web Agent";
                _wmsDesktop.Text = "Chuyển sang Web Desktop";
                _wmsCapture.Enabled = authenticated;
                _wmsDesktop.Enabled = authenticated;
                _wmsLogout.Text = _supraBrowser.AgentInputProtected
                    ? "Mở khóa Web" : "Bật bảo vệ";
                _wmsLogout.Enabled = authenticated;
            }
            else if (desktopMode)
            {
                _wmsCapture.Text = "Chuyển sang Web Agent";
                _wmsDesktop.Text = "Tắt Web Desktop";
                _wmsCapture.Enabled = authenticated && bundleReady;
                _wmsDesktop.Enabled = authenticated;
                _wmsLogout.Text = "Bảo vệ chỉ hỗ trợ Web Agent";
                _wmsLogout.Enabled = false;
            }

            _wmsTest.Enabled = authenticated && active;
            _e196ClearBrowserSession.Enabled = authenticated && !desktopMode &&
                Interlocked.CompareExchange(ref _e196BrowserResetRunning, 0, 0) == 0;
            E141RefreshMonitorUi();
            RenderApi();
            if (!_apiMode && agentMode && ready && _mainTabs.SelectedTab == _wmsWebTab)
                D173E196ScheduleVisualProbe("DOM_READY");
            UpdateD129PicklistReadinessUi();
            UpdateD150PrimaryTakeoverButton();
        }

        private void UpdateD129PicklistReadinessUi()
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action(UpdateD129PicklistReadinessUi));
                return;
            }

            var ready = HasOperationalReadiness();
            _picklistCardTitle.Text = ready
                ? "Xử lý PickList | Sẵn sàng"
                : "Xử lý PickList | Chưa sẵn sàng";
            _picklistCardTitle.ForeColor = ready
                ? D173Sample2Colors(D173IsDarkThemeActive()).Success
                : D173Sample2Colors(D173IsDarkThemeActive()).Error;
            _manualPicklistQuery.Enabled = ready;
            List<string> parsed;
            var valid = TryParseManualPicklistQueries(_manualPicklistQuery.Text, out parsed);
            _manualPicklistSearch.Enabled = ready && valid && Interlocked.CompareExchange(ref _manualPicklistOperationRunning, 0, 0) == 0;
            _manualPicklistGrid.Enabled = ready;
            UpdateManualConfirmAllVisibility();
        }

        private bool VerifyCurrentAgentPasswordForAction(
            string title,
            string message,
            string confirmText,
            string invalidPasswordMessage)
        {
            if (InvokeRequired)
                return (bool)Invoke(new Func<string, string, string, string, bool>(
                    VerifyCurrentAgentPasswordForAction),
                    title, message, confirmText, invalidPasswordMessage);

            AgentSession session = null;
            try { session = SnapshotSession(); } catch { }
            if (session == null || string.IsNullOrWhiteSpace(session.AppUserId)) return false;

            using (var dialog = new AgentPasswordVerificationDialog(
                DisplayAgentUsername(session),
                title,
                message,
                confirmText))
            {
                if (ShowProtectedInputDialog(dialog) != DialogResult.OK) return false;
                var password = dialog.PasswordValue;
                try
                {
                    var privileged = IsD165OneTimeAgentLogin(DisplayAgentUsername(session));
                    var verified = privileged
                        ? VerifyD165PrivilegedAgentProof(session, password)
                        : ExitAuthorization.Verify(ExitVerifierFile, session.AppUserId, password);
                    if (verified) return true;
                    MessageBox.Show(
                        invalidPasswordMessage,
                        title,
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                    return false;
                }
                catch (Exception ex)
                {
                    AgentDiagnostics.Write("D165 PRIVILEGED_AUTH reauth=FAIL type=" + ex.GetType().Name);
                    MessageBox.Show(
                        "Không xác minh được mật khẩu: " + SafeMessage(ex),
                        title,
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                    return false;
                }
                finally { password = null; }
            }
        }

        private bool VerifyCurrentAgentPasswordForBrowserAction(string title, string message, string confirmText)
        {
            return VerifyCurrentAgentPasswordForAction(
                title,
                message,
                confirmText,
                "Mật khẩu xác nhận không đúng. Web hiện tại vẫn được giữ nguyên.");
        }

        private static string BrowserStateLabel(string state)
        {
            switch (state ?? "")
            {
                case "READY": return "Web Confirm sẵn sàng";
                case "READY_EMPTY": return "Web Agent chưa có PickList";
                case "LOGIN_REQUIRED": return "Cần đăng nhập Supra trên trình duyệt";
                case "DASHBOARD_ACCESS_CLICK": return "Đang truy cập SFT3 từ Dashboard";
                case "DASHBOARD_ACCESS_FAILED": return "Không truy cập được SFT3 từ Dashboard";
                case "AUTO_RETRY_CONFIRM": return "Đang mở trang Confirm";
                case "CONFIRM_SETTLING": return "Đang chờ trang Confirm ổn định";
                case "CONFIRM_REFRESHING": return "Đang làm mới dữ liệu Confirm";
                case "CONFIRM_RELOAD_VERIFY": return "Đang kiểm tra dữ liệu sau khi làm mới";
                case "CONFIRM_RETRY_EXHAUSTED": return "Chưa vào được Confirm sau khi thử lại";
                case "LOGIN_OR_DOM_NOT_READY": return "Chờ tải trang Confirm";
                case "CONFIRM_DOM_PARTIAL": return "Đang nhận diện giao diện Confirm";
                case "WRONG_PAGE": return "Sai trang Confirm";
                case "BROWSER_ERROR": return "Lỗi trình duyệt";
                case "DOM_UNAVAILABLE": return "DOM chưa sẵn sàng";
                default: return "Trình duyệt chưa mở";
            }
        }

        

        private static bool TryParseManualPicklistQueries(string raw, out List<string> queries)
        {
            queries = new List<string>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var part in (raw ?? "").Split(','))
            {
                var value = (part ?? "").Trim();
                if (value.Length == 0) continue;
                if (value.Length < 3 || value.Length > 20) return false;
                foreach (var ch in value)
                    if (ch < '0' || ch > '9') return false;
                if (seen.Add(value)) queries.Add(value);
            }
            return queries.Count > 0 && queries.Count <= 10;
        }

        private List<string> GetManualDisplayedPicklists()
        {
            var codes = new List<string>();
            UiSync(() =>
            {
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (DataGridViewRow row in _manualPicklistGrid.Rows)
                {
                    if (row == null || row.IsNewRow) continue;
                    var code = Convert.ToString(row.Cells["PickListCode"].Value) ?? "";
                    code = code.Trim();
                    if (code.Length > 0 && seen.Add(code)) codes.Add(code);
                }
            });
            return codes;
        }

        private void UpdateManualConfirmAllVisibility()
        {
            var count = 0;
            foreach (DataGridViewRow row in _manualPicklistGrid.Rows)
                if (row != null && !row.IsNewRow) count++;
            _manualPicklistConfirmAll.Visible = count >= 2;
            _manualPicklistConfirmAll.Text = count >= 2 ? "Xác nhận tất cả (" + count + ")" : "Xác nhận tất cả";
            _manualPicklistConfirmAll.Enabled =
                count >= 2 && HasAgentSession() && HasReadyConfirmBrowser();
            if (_manualPicklistGrid.Parent != null)
                LayoutManualPicklistCard(_manualPicklistGrid.Parent);
        }

        private void LayoutManualPicklistCard(Control host)
        {
            if (host == null || host.IsDisposed) return;

            var width = Math.Max(220, host.ClientSize.Width);
            var height = Math.Max(130, host.ClientSize.Height);
            const int left = 16;
            const int right = 16;
            // Compact top card: search/query share one row and bulk confirm wraps.
            var compact = width < 730;
            // When bulk confirm is hidden, the headers must sit immediately
            // below the input even in a narrow middle-column card.
            var bulkInline = compact && _manualPicklistConfirmAll.Visible && width >= 410;
            var gridTop = compact && _manualPicklistConfirmAll.Visible && !bulkInline ? 114 : 80;
            var statusHeight = host.ClientSize.Height < 190 ? 22 : 26;
            const int statusBottom = 8;
            const int gap = 4;

            _picklistCardTitle.SetBounds(left, 10, Math.Max(180, width - left - right), 24);
            if (compact)
            {
                var searchWidth = Math.Min(110, Math.Max(75, (width - 32) / 4));
                if (bulkInline)
                {
                    const int bulkWidth = 154;
                    _manualPicklistQuery.SetBounds(left, 42,
                        Math.Max(126, width - 48 - searchWidth - bulkWidth), 30);
                    _manualPicklistSearch.SetBounds(width - 16 - bulkWidth - 6 - searchWidth,
                        40, searchWidth, 32);
                    _manualPicklistConfirmAll.SetBounds(width - 16 - bulkWidth, 40,
                        bulkWidth, 32);
                }
                else
                {
                    _manualPicklistQuery.SetBounds(left, 42,
                        Math.Max(128, width - 40 - searchWidth), 30);
                    _manualPicklistSearch.SetBounds(width - 16 - searchWidth,
                        40, searchWidth, 32);
                    _manualPicklistConfirmAll.SetBounds(left, 78,
                        Math.Min(170, width - 32), 30);
                }
            }
            else
            {
                _manualPicklistQuery.SetBounds(left, 42, Math.Max(150, width - 16 - 120 - 170 - 24 - left), 30);
                _manualPicklistSearch.SetBounds(width - 16 - 120 - 170 - 8, 40, 120, 34);
                _manualPicklistConfirmAll.SetBounds(width - 16 - 160, 40, 160, 34);
            }
            // E182 FIELD: use the actual available PickList height. The former
            // 58px minimum plus status bottom anchor placed the status outside
            // short 40%-overview cards, leaving overlapping/clipped controls.
            var statusTop = Math.Max(gridTop + 58 + gap,
                height - statusBottom - statusHeight);
            var gridHeight = Math.Max(58, statusTop - gridTop - gap);
            // Preserve D137's 58px minimum whenever it fits. Short 40%
            // overview cards must cap the grid to available space instead of
            // pushing the status offscreen (Agent180 FIELD failure).
            var availableGridHeight = Math.Max(28,
                height - gridTop - statusBottom - statusHeight - gap);
            gridHeight = Math.Min(gridHeight, availableGridHeight);
            statusTop = gridTop + gridHeight + gap;
            _manualPicklistGrid.SetBounds(left, gridTop, Math.Max(180, width - left - right), gridHeight);
            _manualPicklistStatus.SetBounds(left, statusTop, Math.Max(180, width - left - right), statusHeight);
            ApplyManualPicklistCriticalLayout(_autoSizeColumnsEnabled);
        }

        private void ApplyManualPicklistCriticalLayout(bool forceResponsive)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<bool>(ApplyManualPicklistCriticalLayout), forceResponsive);
                return;
            }
            if (_manualPicklistGrid == null || _manualPicklistGrid.IsDisposed || _manualPicklistGrid.Columns.Count < 3) return;

            var pick = _manualPicklistGrid.Columns["PickListCode"];
            var action = _manualPicklistGrid.Columns["ConfirmAction"];
            var status = _manualPicklistGrid.Columns["ConfirmStatus"];
            if (pick == null || action == null || status == null) return;

            pick.Visible = true;
            action.Visible = true;
            status.Visible = true;
            pick.DisplayIndex = 0;
            action.DisplayIndex = 1;
            status.DisplayIndex = 2;

            var available = Math.Max(275,
                _manualPicklistGrid.ClientSize.Width -
                (_manualPicklistGrid.Controls.OfType<VScrollBar>().Any(v => v.Visible)
                    ? SystemInformation.VerticalScrollBarWidth
                    : 4));

            pick.MinimumWidth = 110;
            action.MinimumWidth = 75;
            status.MinimumWidth = 90;

            var currentTotal = pick.Width + action.Width + status.Width;
            if (!forceResponsive && currentTotal <= available)
            {
                _manualPicklistGrid.ScrollBars = ScrollBars.None;
                return;
            }

            var actionWidth = Math.Min(124, Math.Max(75, (int)Math.Round(available * 0.24)));
            var pickWidth = Math.Min(250, Math.Max(110, (int)Math.Round(available * 0.39)));
            var statusWidth = available - actionWidth - pickWidth;
            if (statusWidth < 90)
            {
                pickWidth = Math.Max(110, pickWidth - (90 - statusWidth));
                statusWidth = available - actionWidth - pickWidth;
            }

            pick.AutoSizeMode = DataGridViewAutoSizeColumnMode.None;
            action.AutoSizeMode = DataGridViewAutoSizeColumnMode.None;
            status.AutoSizeMode = DataGridViewAutoSizeColumnMode.None;
            pick.Width = pickWidth;
            action.Width = actionWidth;
            status.Width = Math.Max(90, statusWidth);
            _manualPicklistGrid.ScrollBars = ScrollBars.None;
        }

        private void SearchManualPicklists()
        {
            if (Interlocked.CompareExchange(ref _manualPicklistOperationRunning, 1, 0) != 0)
            {
                Ui(() => _manualPicklistStatus.Text = "Đang xử lý PickList...");
                return;
            }

            List<string> queries = null;
            UiSync(() =>
            {
                if (!TryParseManualPicklistQueries(_manualPicklistQuery.Text, out queries))
                    queries = null;
                _manualPicklistSearch.Enabled = false;
                _manualPicklistConfirmAll.Visible = false;
                _manualPicklistGrid.Enabled = false;
                _manualPicklistGrid.Rows.Clear();
                _manualPicklistStatus.Text = "Đang tìm PickList trên Web Confirm...";
                _manualPicklistStatus.ForeColor = Color.FromArgb(88, 104, 115);
            });

            string singleAutoConfirm = null;
            try
            {
                if (queries == null || queries.Count == 0)
                    throw new InvalidOperationException("Nhập tối thiểu 3 số cho mỗi PickList; tối đa 10 giá trị, ngăn cách bằng dấu phẩy.");
                if (!HasAgentSession())
                    throw new InvalidOperationException("Cần xác minh Agent bằng tài khoản quản trị trước.");
                if (!HasReadyConfirmBrowser())
                    throw new InvalidOperationException("Web Confirm chưa sẵn sàng. Hãy mở Trình duyệt Agent hoặc Trình duyệt Desktop và đăng nhập Supra.");

                var result = _apiMode ? ManualApiSearch(queries) : _supraBrowser.SearchMany(queries, true);
                MarkD157WmsProof();
                Ui(() => RecordD173LocalAgentActivity("Tìm kiếm PickList"));
                // E103: reuse the same DOM scan's exact full-PL candidate list.
                // A suffix matching multiple PickLists is a manual choice, not a
                // request for an extra WMS query. Never auto-confirm ambiguity.
                var manualCandidates = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var exactCode in result.Matches)
                    if (Regex.IsMatch(exactCode ?? "", "^PL[0-9]+$", RegexOptions.IgnoreCase))
                        manualCandidates.Add(exactCode);
                foreach (var fragment in result.AmbiguousFragments)
                {
                    List<string> choices;
                    if (!result.Candidates.TryGetValue(fragment, out choices) || choices == null)
                        continue;
                    foreach (var code in choices)
                        if (Regex.IsMatch(code ?? "", "^PL[0-9]+$", RegexOptions.IgnoreCase))
                            manualCandidates.Add(code);
                }
                var candidateOverflow = manualCandidates.Count > 50;
                var displayCodes = manualCandidates.OrderBy(x => x, StringComparer.OrdinalIgnoreCase)
                    .Take(50).ToList();
                // E103: automatically confirm only a globally unique, unambiguous result.
                // Missing/ambiguous fragments are never implicitly confirmed.
                if (string.Equals(result.Result, "FOUND", StringComparison.Ordinal) &&
                    result.Matches.Count == 1 && displayCodes.Count == 1 &&
                    result.AmbiguousFragments.Count == 0 &&
                    result.MissingFragments.Count == 0)
                    singleAutoConfirm = result.Matches[0];

                Ui(() =>
                {
                    _manualPicklistGrid.Rows.Clear();
                    foreach (var code in displayCodes)
                    {
                        var rowIndex = _manualPicklistGrid.Rows.Add(code, "Xác nhận", "Sẵn sàng xác nhận");
                        var row = _manualPicklistGrid.Rows[rowIndex];
                        row.Cells["ConfirmAction"].ReadOnly = false;
                        row.Cells["ConfirmAction"].ToolTipText = "Xác nhận đúng PickList này trên Web Confirm";
                        row.Cells["ConfirmStatus"].ToolTipText = "Trạng thái xử lý PickList";
                    }
                    ApplyManualPicklistCriticalLayout(true);

                    if (string.Equals(result.Result, "AMBIGUOUS", StringComparison.Ordinal))
                    {
                        _manualPicklistStatus.Text =
                            result.AmbiguousFragments.Count + " từ khóa khớp nhiều PickList · " +
                            displayCodes.Count + " mã đầy đủ để xác nhận từng đơn hoặc tất cả." +
                            (candidateOverflow ? " Có hơn 50 kết quả; nhập thêm số để thu hẹp danh sách." : "");
                        _manualPicklistStatus.ForeColor = Color.FromArgb(180, 116, 30);
                    }
                    else if (string.Equals(result.Result, "FOUND", StringComparison.Ordinal))
                    {
                        _manualPicklistStatus.Text =
                            "Tìm thấy " + result.Matches.Count + " PickList duy nhất" +
                            (result.MissingFragments.Count > 0
                                ? " · " + result.MissingFragments.Count + " từ khóa không có kết quả sau khi tìm lại."
                                : ".");
                        _manualPicklistStatus.ForeColor = Color.FromArgb(35, 122, 76);
                    }
                    else if (string.Equals(result.Result, "NOT_FOUND", StringComparison.Ordinal))
                    {
                        _manualPicklistStatus.Text = "Không tìm thấy PickList phù hợp.";
                        _manualPicklistStatus.ForeColor = Color.FromArgb(180, 76, 60);
                    }
                    else
                    {
                        _manualPicklistStatus.Text = "Không thể tìm PickList: " + (result.Result ?? "LOOKUP_ERROR") + ".";
                        _manualPicklistStatus.ForeColor = Color.FromArgb(180, 76, 60);
                    }
                    UpdateManualConfirmAllVisibility();
                    ApplyColumnSizingIfEnabled(_manualPicklistGrid);
                });

                AgentDiagnostics.WriteAudit(
                    "MANUAL_PICKLIST_SEARCH adapter=BROWSER_DOM result=" + result.Result +
                    " query_count=" + queries.Count +
                    " missing_queries=" + result.MissingFragments.Count +
                    " ambiguous_queries=" + result.AmbiguousFragments.Count +
                    " matches=" + result.Matches.Count +
                    " search_click=" + (result.SearchClicked ? "1" : "0") +
                    " session_extract=false direct_wms_api=false");
                Ui(() => RecordD173LocalAgentActivity("Xử lý xác nhận PickList thủ công"));
            }
            catch (Exception ex)
            {
                Ui(() =>
                {
                    _manualPicklistStatus.Text = SafeMessage(ex);
                    _manualPicklistStatus.ForeColor = Color.FromArgb(180, 76, 60);
                    _manualPicklistConfirmAll.Visible = false;
                });
                Log("Manual PickList browser search fail: " + SafeMessage(ex));
            }
            finally
            {
                Interlocked.Exchange(ref _manualPicklistOperationRunning, 0);
                Ui(() =>
                {
                    List<string> parsed;
                    _manualPicklistSearch.Enabled =
                        HasOperationalReadiness() &&
                        TryParseManualPicklistQueries(_manualPicklistQuery.Text, out parsed);
                    _manualPicklistGrid.Enabled = HasOperationalReadiness();
                    UpdateManualConfirmAllVisibility();
                });
            }
            // Search releases _manualPicklistOperationRunning before confirmation.
            // Reuse the existing WMS browser + Firestore idempotency guard.
            if (!string.IsNullOrWhiteSpace(singleAutoConfirm))
                ConfirmManualPicklist(singleAutoConfirm);
        }

        

        private static string ManualOutcomeText(string status)
        {
            switch (status ?? "")
            {
                case "CONFIRMED": return "Đã xác nhận thành công";
                case "ALREADY_CONFIRMED": return "Đã xác nhận trước đó";
                case "PICKLIST_NOT_READY": return "PickList chưa khả dụng để xác nhận";
                case "WMS_CONFIRM_ACTION_UNAVAILABLE": return "Nút xác nhận trên WMS chưa khả dụng";
                case "WMS_CONFIRM_RESPONSE_MISSING": return "WMS không gửi được kết quả sau thao tác xác nhận";
                case "WMS_CONFIRM_ERROR_AFTER_CLICK": return "WMS phản hồi lỗi sau khi bấm xác nhận";
                case "CONFIRM_REJECTED": return "Supra từ chối xác nhận";
                case "CONFIRM_CONFLICT": return "Xung đột trạng thái PickList";
                case "SESSION_EXPIRED":
                case "WMS_SESSION_REQUIRED":
                case "WEB_CONFIRM_REQUIRED": return "Web Confirm chưa sẵn sàng";
                case "EXACT_CODE_NOT_RESOLVED": return "PickList đã thay đổi · cần tìm lại";
                case "AMBIGUOUS_PICKLIST": return "Có nhiều PickList trùng số đuôi";
                case "FORBIDDEN": return "Supra từ chối quyền xác nhận";
                case "PROXY_BLOCK":
                case "PROXY_AUTH_REQUIRED":
                case "TRANSPORT_FAIL": return "Kết nối Supra đang gián đoạn";
                case "RATE_LIMITED": return "Hệ thống đang giới hạn yêu cầu";
                case "SERVER_ERROR": return "Supra đang lỗi máy chủ";
                case "CONFIRM_IN_PROGRESS_OR_UNCERTAIN": return "Chưa chắc chắn · không xác nhận lại";
                default: return "Không hoàn tất · " + (string.IsNullOrWhiteSpace(status) ? "CONFIRM_ERROR" : status);
            }
        }

        private void ConfirmManualPicklist(string pickListCode)
        {
            ConfirmManualPicklists(new[] { pickListCode });
        }

        private void ConfirmAllManualPicklists()
        {
            var codes = GetManualDisplayedPicklists();
            if (codes.Count < 2) return;
            ConfirmManualPicklists(codes);
        }

        private void ConfirmManualPicklists(IEnumerable<string> pickListCodes)
        {
            if (Interlocked.CompareExchange(ref _manualPicklistOperationRunning, 1, 0) != 0)
            {
                Ui(() => _manualPicklistStatus.Text = "Đang xử lý PickList...");
                return;
            }

            var codes = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var raw in pickListCodes ?? new string[0])
            {
                var code = (raw ?? "").Trim().ToUpperInvariant();
                if (!Regex.IsMatch(code, "^PL[0-9]+$") || !seen.Add(code)) continue;
                codes.Add(code);
            }

            UiSync(() =>
            {
                _manualPicklistGrid.Enabled = false;
                _manualPicklistSearch.Enabled = false;
                _manualPicklistConfirmAll.Enabled = false;
                _manualPicklistStatus.Text = codes.Count <= 1
                    ? "Đang xác nhận PickList trên Web Confirm..."
                    : "Đang xác nhận " + codes.Count + " PickList...";
                _manualPicklistStatus.ForeColor = Color.FromArgb(88, 104, 115);
            });

            try
            {
                if (codes.Count == 0) throw new InvalidOperationException("Chưa chọn PickList.");
                if (codes.Count > 50) throw new InvalidOperationException("Tối đa 50 PickList hiển thị cho một lần xác nhận tất cả.");
                if (!HasAgentSession()) throw new InvalidOperationException("Phiên xác minh Agent không còn hợp lệ.");
                if (!HasReadyConfirmBrowser()) throw new InvalidOperationException("Web Confirm chưa sẵn sàng.");

                EnsureFreshToken();
                var appSession = SnapshotSession();
                if (!_agentSessionGate.IsCurrent(appSession, _agentInstanceId))
                    throw new InvalidOperationException("Phiên Agent này đã bị thay thế bởi Agent khác.");


                // E140: manual Agent confirmation uses the same WMS three-state
                // classification as PDA. Persistent full-PickList duplicate
                // guards are intentionally not consulted for this trial.
                var statusByCode = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                var alreadyConfirmed = 0;
                var uncertain = 0;
                var confirmedCount = 0;
                var failedCount = 0;
                foreach (var code in codes)
                {
                    string status = "WMS_CONFIRM_RESPONSE_MISSING";
                    try
                    {
                        var suffix = code.Substring(2);
                        if (_apiMode) status=ManualApiConfirm(code,appSession);
                    else
                    {
                    var lookup = _supraBrowser.SearchMany(new[] { suffix }, true, false, false);
                        List<string> candidates;
                        if (!lookup.Candidates.TryGetValue(suffix, out candidates) || candidates == null)
                            candidates = new List<string>();
                        if (candidates.Count != 1 ||
                            !string.Equals(candidates[0], code, StringComparison.OrdinalIgnoreCase))
                            status = candidates.Count == 0 ? "NOT_FOUND" : "AMBIGUOUS_PICKLIST";
                        else if (lookup.UnselectableFragments.Contains(suffix))
                            status = lookup.AlreadyConfirmedFragments.Contains(suffix)
                                ? "ALREADY_CONFIRMED" : "PICKLIST_NOT_READY";
                        else if (ApiUncertainCode(code))
                            status = "WMS_CONFIRM_RESPONSE_MISSING";
                        else
                        {
                            // Preserve WMS role/generation check; this path is
                            // local administrative work, not a bypass for auth.
                            var result = _supraBrowser.ConfirmExact(code);
                            status = result.Result ?? "WMS_CONFIRM_RESPONSE_MISSING";
                            if (status == "WMS_CONFIRM_RESPONSE_MISSING" &&
                                _supraBrowser.VerifyExactAlreadyConfirmedReadOnly(code, suffix))
                                status = "ALREADY_CONFIRMED";
                        }
                    }
                    }
                    catch (Exception ex)
                    {
                        status = "WMS_CONFIRM_RESPONSE_MISSING";
                        Log("D173_E140 manual_confirm failed type=" + ex.GetType().Name +
                            " full_picklist=redacted");
                    }
                    statusByCode[code] = status;
                    if (status == "ALREADY_CONFIRMED") alreadyConfirmed++;
                    else if (status == "CONFIRMED") confirmedCount++;
                    else if (status == "WMS_CONFIRM_RESPONSE_MISSING" ||
                             status == "WMS_CONFIRM_ERROR_AFTER_CLICK") uncertain++;
                    else failedCount++;
                    AgentDiagnostics.WriteAudit(
                        "D173_E140_MANUAL_CONFIRM result=" + status +
                        " persistent_guard=OFF code=redacted");
                }

                Ui(() =>
                {
                    foreach (DataGridViewRow row in _manualPicklistGrid.Rows)
                    {
                        if (row == null || row.IsNewRow) continue;
                        var code = Convert.ToString(row.Cells["PickListCode"].Value) ?? "";
                        string rowStatus;
                        if (statusByCode.TryGetValue(code, out rowStatus))
                        {
                            row.Cells["ConfirmStatus"].Value = ManualOutcomeText(rowStatus);
                            if (string.Equals(rowStatus, "CONFIRMED", StringComparison.Ordinal) ||
                                string.Equals(rowStatus, "ALREADY_CONFIRMED", StringComparison.Ordinal))
                            {
                                row.Cells["ConfirmAction"].Value = "Đã xác nhận";
                                row.Cells["ConfirmAction"].ReadOnly = true;
                            }
                            else if (string.Equals(rowStatus, "CONFIRM_IN_PROGRESS_OR_UNCERTAIN", StringComparison.Ordinal))
                            {
                                row.Cells["ConfirmAction"].Value = "Không gửi lại";
                                row.Cells["ConfirmAction"].ReadOnly = true;
                            }
                            else
                            {
                                row.Cells["ConfirmAction"].Value = "Xác nhận";
                                row.Cells["ConfirmAction"].ReadOnly = false;
                            }
                        }
                    }

                    var totalOk = confirmedCount + alreadyConfirmed;
                    if (codes.Count == 1)
                    {
                        string singleStatus;
                        statusByCode.TryGetValue(codes[0], out singleStatus);
                        _manualPicklistStatus.Text = codes[0] + " · " + ManualOutcomeText(singleStatus ?? "CONFIRM_ERROR");
                    }
                    else
                    {
                        _manualPicklistStatus.Text =
                            "Đã xử lý " + codes.Count + " PickList · thành công " + totalOk +
                            (uncertain > 0 ? " · chưa chắc chắn " + uncertain : "") +
                            (failedCount > 0 ? " · lỗi " + failedCount : "");
                    }
                    _manualPicklistStatus.ForeColor =
                        uncertain == 0 && failedCount == 0
                            ? Color.FromArgb(35, 122, 76)
                            : Color.FromArgb(180, 76, 60);
                    ApplyManualPicklistCriticalLayout(true);
                });

                AgentDiagnostics.WriteAudit(
                    "MANUAL_PICKLIST_CONFIRM adapter=BROWSER_DOM requested=" + codes.Count +
                    " confirmed=" + confirmedCount +
                    " already=" + alreadyConfirmed +
                    " uncertain=" + uncertain +
                    " failed=" + failedCount +
                    " session_extract=false direct_wms_api=false");
            }
            catch (Exception ex)
            {
                Ui(() =>
                {
                    _manualPicklistStatus.Text = SafeMessage(ex);
                    _manualPicklistStatus.ForeColor = Color.FromArgb(180, 76, 60);
                });
                Log("Manual PickList browser confirm fail: " + SafeMessage(ex));
            }
            finally
            {
                Interlocked.Exchange(ref _manualPicklistOperationRunning, 0);
                Ui(() =>
                {
                    List<string> parsed;
                    _manualPicklistSearch.Enabled =
                        TryParseManualPicklistQueries(_manualPicklistQuery.Text, out parsed);
                    _manualPicklistGrid.Enabled =
                        HasAgentSession() && HasReadyConfirmBrowser();
                    UpdateManualConfirmAllVisibility();
                });
            }
        }

        

        private void ActivateRelayRuntime()
        {
            try
            {
                AgentRuntimeGuard.EnsureWatchdog();
                QueueD128BrowserStateRefresh();
                ReconcileOperationalReadiness();
                Ui(() => _identity.Text = "Agent: " + Environment.MachineName + " / " + CurrentSessionUser());
            }
            catch (Exception ex)
            {
                Log("Relay runtime chưa thể tự khởi động: " + SafeMessage(ex));
            }
        }

        private void ReconcileOperationalReadiness()
        {
            var ready = HasOperationalReadiness();
            Ui(() =>
            {
                UpdateD129AgentHeader();
                UpdateD129SupraUi();
                UpdateD129PicklistReadinessUi();
            });

            // D161 field repair: authenticated Agent transport must stay alive even
            // while Web Confirm is not ready. This lets one degraded PRIMARY receive
            // the PDA request, persist History and ACK WMS_SESSION_REQUIRED instead
            // of leaving the PDA to expire with a blank Agent history.
            if (HasAgentSession())
            {
                if (_listenCts == null) StartListening();
                Ui(() =>
                {
                    _listen.Enabled = true;
                    if (!ready)
                    {
                        _manualPicklistGrid.Enabled = false;
                        UpdateManualConfirmAllVisibility();
                    }
                });
                return;
            }

            if (_listenCts != null || _leaderCoordinator != null) StopListening();
            Ui(() =>
            {
                _listen.Enabled = false;
                _manualPicklistGrid.Enabled = false;
                UpdateManualConfirmAllVisibility();
            });
        }

        private bool ConfirmD167SkuWebConflict(string previewText)
        {
            // Called by the SKU background worker. Do NOT Invoke/BeginInvoke a
            // modal box owned by the main Agent window: that would stop UI
            // responsiveness and could delay live PDA PickList confirmations.
            if(!HasAgentSession() || IsDisposed || Disposing || string.IsNullOrWhiteSpace(previewText))
                return false;
            try
            {
                var approved = MessageBox.Show(
                    previewText,
                    "D167 · Duyệt nguồn SKU",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2) == DialogResult.Yes;
                return approved && HasAgentSession() && _leaderCoordinator != null &&
                    _leaderCoordinator.IsLeader;
            }
            catch { return false; }
        }

        private void StartLeaderCoordination()
        {
            if (_leaderCoordinator != null) return;
            _leaderCoordinator = new FirestoreAgentLeaderCoordinator(
                SnapshotSession,
                EnsureFreshToken,
                HasReadyConfirmBrowser,
                ProbeSupraBrowserForTakeover,
                ProbeD157TargetWmsForTakeover,
                IsBusinessAllowed,
                _agentInstanceId,
                Log,
                (role, primaryId) =>
                {
                    Ui(() => { if (_apiMode) RenderApiStatus(); });
                    ApplyD140AgentSyncRole(role);
                    if (role == FirestoreAgentRole.PRIMARY)
                        _d167SkuCoordinator.OnPrimaryOrWmsReady();
                    else _d167SkuCoordinator.OnLostPrimary();
                    E141RecordRole(role);
                    Ui(() =>
                    {
                        if (_apiMode) RenderApi();
                        var roleText = role == FirestoreAgentRole.PRIMARY
                            ? "PRIMARY"
                            : (role == FirestoreAgentRole.NEXT_A
                                ? "NGỦ ĐÔNG · NEXT A"
                                : (role == FirestoreAgentRole.NEXT_B ? "NGỦ ĐÔNG · NEXT B" : "NGỦ ĐÔNG"));
                        _identity.Text = "Agent: " + Environment.MachineName + " / " + CurrentSessionUser() + " / " + roleText;
                        UpdateD129AgentHeader();
                        UpdateD150PrimaryTakeoverButton();
                        if (role == FirestoreAgentRole.PRIMARY) RefreshD119OperationalViews(true);
                    });
                },
                () =>
                {
                    var transport = _d169LiveConfirmTransport;
                    return (transport == null || !transport.HasActiveBatch) &&
                        Interlocked.CompareExchange(ref _manualPicklistOperationRunning, 0, 0) == 0 &&
                        Interlocked.CompareExchange(ref _d167AutomaticConfirmRunning, 0, 0) == 0 &&
                        Interlocked.CompareExchange(ref _d157SessionValidationRunning, 0L, 0L) == 0L &&
                        Interlocked.CompareExchange(ref _readinessRefreshRunning, 0L, 0L) == 0L &&
                        !InteractiveTextEntryActive() &&
                        (_supraBrowser == null || _supraBrowser.AgentInputProtected) &&
                        !_d150PrimaryTakeoverRunning;
                },
                preferred =>
                {
                    // D169-E057: authenticated VPS alert is broadcast to both
                    // currently connected admin/tamnv2 Agent listeners. Never
                    // prompt only on the local PRIMARY-holder workstation.
                },
                request => HandleD169VpsConsentEvent(request),
                D173E140IsWebUnavailable,
                D173E140SkuOnlyWakeAllowed);
            _leaderCoordinator.Start();
            StartD157AgentFeatures();
            D173E140StartPickerUnlockRealtime();
        }

        private void StopLeaderCoordination()
        {
            D173E140StopPickerUnlockRealtime();
            StopD157AgentFeatures();
            var coordinator = _leaderCoordinator;
            _leaderCoordinator = null;
            _d167SkuCoordinator.OnLostPrimary();
            ApplyD140AgentSyncRole(FirestoreAgentRole.DEEP_HIBERNATE);
            try { if (coordinator != null) coordinator.Stop(); } catch { }
        }

        private void QueueD128BrowserStateRefresh()
        {
            if (!HasAgentSession()) return;
            if (Interlocked.CompareExchange(ref _d157SessionValidationRunning, 0L, 0L) != 0L) return;
            if (Interlocked.CompareExchange(ref _readinessRefreshRunning, 1L, 0L) != 0L) return;
            Task.Run(() =>
            {
                try
                {
                    EnsureD128BrowserReadyPath();
                    RefreshSupraBrowserStatus();
                }
                finally { Interlocked.Exchange(ref _readinessRefreshRunning, 0L); }
            });
        }

        private void EnsureD128BrowserReadyPath(bool verifiedApiExpiry=false)
        {
            if (Interlocked.CompareExchange(ref _e196BrowserResetRunning, 0, 0) != 0) return;
            if ((_apiMode && !verifiedApiExpiry) || _supraBrowser == null || _supraBrowser.IsDesktopSelected()) return;
            if (_autoAgentBrowserSuppressedByUser) return;
            if (!AgentBrowserBundle.SnapshotStatus().Ready) return;
            if (!string.Equals(_supraBrowserState, "NOT_OPEN", StringComparison.Ordinal))
                return;

            var state = _supraBrowser.OpenAgentBackground();
            _supraBrowserReady = state.Ready;
            _supraBrowserHidden = state.Hidden;
            _supraBrowserState = state.State ?? "LOADING";
        }

        private bool _d173E149WmsLoginPromptShown;

        private void RefreshSupraBrowserStatus()
        {
            if (Interlocked.CompareExchange(ref _e196BrowserResetRunning, 0, 0) != 0) return;
            if (_supraBrowser == null) return;
            var wasReady = _supraBrowserReady;
            try
            {
                var state = _supraBrowser.RefreshState();
                _supraBrowserReady = state.Ready;
                _supraBrowserHidden = state.Hidden;
                _supraBrowserState = state.State ?? "NOT_OPEN";
                _d173E140WebLoginRequired = state.LoginMarkerDetected;
                _d173E140WebUnavailable = state.LoginMarkerDetected ||
                    _supraBrowserState == "BROWSER_ERROR" ||
                    _supraBrowserState == "NOT_OPEN" ||
                    _supraBrowserState == "DASHBOARD_ACCESS_FAILED" ||
                    _supraBrowserState == "CONFIRM_RETRY_EXHAUSTED";
                if (!_apiMode) { E278ObserveWebHealth(state); E141ObserveWeb(state); }
                Ui(() =>
                {
                    UpdateD129SupraUi(state);
                    if (_supraBrowser.IsAgentOwnedMode())
                    {
                        // E149: re-parent even after a previously attached Host was
                        // replaced while the old placeholder stayed invisible.
                        SizeEmbeddedWmsViewport();
                        if (!_apiMode && state.LoginMarkerDetected && HasAgentSession() &&
                            !_d173E149WmsLoginPromptShown)
                        {
                            _d173E149WmsLoginPromptShown = true;
                            if (!Visible || WindowState == FormWindowState.Minimized)
                                RestoreFromTray();
                            if (!_wmsTabUserHidden)
                            {
                                _mainTabs.SelectedTab = _wmsWebTab;
                                SizeEmbeddedWmsViewport();
                                Activate();
                            }
                            else
                            {
                                // Reopen through the existing protected tab toggle,
                                // preserving the Agent-password gate if hidden.
                                _wmsStatus.Text = "Phiên Web hết hạn · xác thực để mở tab đăng nhập";
                                ToggleWmsWebTab();
                            }
                        }
                        if (!state.LoginMarkerDetected)
                            _d173E149WmsLoginPromptShown = false;
                    }
                });
            }
            catch (Exception ex)
            {
                _supraBrowserReady = false;
                _supraBrowserState = "BROWSER_ERROR";
                _d173E140WebLoginRequired = false;
                _d173E140WebUnavailable = true;
                Ui(() => _wmsStatus.Text = "Web Confirm: lỗi trình duyệt");
                AgentDiagnostics.Write("SUPRA_BROWSER readiness=FAIL type=" + ex.GetType().Name);
                if (_e141WebMonitorEnabled && E141AuthorizedVps())
                    AgentDiagnostics.Write("E141 WEB_MONITOR event=READINESS_FAIL type=" +
                        ex.GetType().Name);
            }

            if (wasReady != _supraBrowserReady)
            {
                var coordinator = _leaderCoordinator;
                if (coordinator != null) coordinator.RequestRoleRefreshBeforeBusiness();
            }
            if (_supraBrowserReady && _d167SkuCoordinator != null)
                _d167SkuCoordinator.OnPrimaryOrWmsReady();
            ReconcileOperationalReadiness();
        }

        private void OpenSupraConfirmBrowser(bool desktop)
        {
            if (Interlocked.CompareExchange(ref _e196BrowserResetRunning, 0, 0) != 0) return;
            var targetLabel = desktop ? "Web Desktop" : "Web Agent";
            var active = _supraBrowser != null && _supraBrowser.HasActiveBrowser();
            var sameMode = active && (desktop ? _supraBrowser.IsDesktopSelected() : _supraBrowser.IsAgentOwnedMode());

            if (sameMode)
            {
                if (!VerifyCurrentAgentPasswordForBrowserAction(
                    "Tắt " + targetLabel,
                    "Web Confirm đang phục vụ xử lý PickList. Nhập mật khẩu Agent hiện tại để tắt có chủ đích.",
                    "Tắt Web"))
                    return;

                try
                {
                    _supraBrowser.StopManagedBrowser();
                    _autoAgentBrowserSuppressedByUser = true;
                    _supraBrowserReady = false;
                    _supraBrowserHidden = false;
                    _supraBrowserState = "NOT_OPEN";
                    Log("SUPRA_BROWSER stop mode=" + (desktop ? "DESKTOP" : "AGENT") + " protected=true");
                }
                catch (Exception ex)
                {
                    Log("SUPRA_BROWSER stop fail type=" + ex.GetType().Name + " detail=" + SafeMessage(ex));
                }
                Ui(() => UpdateD129SupraUi());
                ReconcileOperationalReadiness();
                return;
            }

            if (active)
            {
                var current = _supraBrowser.ActiveModeLabel();
                if (!VerifyCurrentAgentPasswordForBrowserAction(
                    "Chuyển Web Confirm",
                    current + " đang chạy. Agent sẽ tắt Web hiện tại trước khi mở " + targetLabel +
                    " để tránh hai cơ chế cùng thao tác. Nhập mật khẩu Agent để tiếp tục.",
                    "Chuyển Web"))
                    return;
            }

            Ui(() =>
            {
                _wmsStatus.Text = desktop ? "Đang mở Web Desktop..." : "Đang mở Web Agent...";
                _supraCardTitle.Text = "Đăng nhập Supra | Đang chuẩn bị | " + targetLabel;
            });

            try
            {
                _autoAgentBrowserSuppressedByUser = desktop;
                var state = desktop
                    ? _supraBrowser.OpenOrShowDesktop()
                    : _supraBrowser.OpenAgentBackground();
                _supraBrowserReady = state.Ready;
                _supraBrowserHidden = state.Hidden;
                _supraBrowserState = state.State ?? "NOT_OPEN";
                RefreshSupraBrowserStatus();
                if (!desktop)
                    Ui(() =>
                    {
                        if (_mainTabs.SelectedTab != _wmsWebTab)
                            _mainTabs.SelectedTab = _wmsWebTab;
                        // Host may start after the tab was already selected.
                        ActivateEmbeddedWmsTab();
                    });
                Log("SUPRA_BROWSER open mode=" + (desktop ? "DESKTOP" : "AGENT") +
                    " state=" + _supraBrowserState +
                    " ready=" + (_supraBrowserReady ? "1" : "0") +
                    " page=" + (state.Url ?? "") +
                    " search=" + state.SearchCount +
                    " confirm=" + state.ConfirmCount +
                    " table=" + state.TableCount +
                    " frames=" + state.FrameCount +
                    " loaded=" + (state.PageLoaded ? "1" : "0") +
                    " login_marker=" + (state.LoginMarkerDetected ? "1" : "0") +
                    " exclusive_mode=true session_extract=false direct_wms_api=false auto_fallback=false");
            }
            catch (Exception ex)
            {
                _supraBrowserReady = false;
                _supraBrowserState = "BROWSER_ERROR";
                Ui(() => UpdateD129SupraUi());
                Log("SUPRA_BROWSER open fail mode=" + (desktop ? "DESKTOP" : "AGENT") +
                    " type=" + ex.GetType().Name + " detail=" + SafeMessage(ex) + " auto_fallback=false");
            }
            finally { SetProbeButtonsEnabled(true); }
        }

        // Visibility of a tab is presentation state, not WMS runtime state.
        // Showing an already-running hidden browser retains the existing
        // authenticated Agent-password gate before exposing WMS content.
        private void ToggleWmsWebTab()
        {
            if (_wmsTabUserHidden)
            {
                if (_supraBrowser != null && _supraBrowser.HasActiveBrowser() &&
                    _supraBrowser.IsAgentOwnedMode() && _supraBrowserHidden &&
                    !VerifyCurrentAgentPasswordForBrowserAction(
                        "Hiện Web Confirm", "Nhập mật khẩu Agent hiện tại để hiện Web Confirm.",
                        "Hiện Web"))
                    return;
                _wmsTabUserHidden = false;
                if (!_mainTabs.TabPages.Contains(_wmsWebTab))
                    _mainTabs.TabPages.Add(_wmsWebTab);
                _toggleWmsTab.Text = "Ẩn tab trình duyệt";
                // SelectionChanged attaches exactly once; do not launch a second
                // WMS browser when a tab is revealed while the host is starting.
                _mainTabs.SelectedTab = _wmsWebTab;
            }
            else
            {
                _wmsTabUserHidden = true;
                if (_mainTabs.SelectedTab == _wmsWebTab)
                    _mainTabs.SelectedTab = _overviewPage;
                if (_mainTabs.TabPages.Contains(_wmsWebTab))
                    _mainTabs.TabPages.Remove(_wmsWebTab);
                // E141: closing the Agent tab never hides its standalone WebView2
                // host or changes the existing WMS profile/session.
                _toggleWmsTab.Text = "Hiển thị tab trình duyệt";
                UpdateD129SupraUi();
            }
        }

        // E143: embed only our existing authenticated WebView2 host HWND;
        // never create a second profile/process or touch a desktop WMS window.
        private void LayoutE143WebToolbar()
        {
            var width = _wmsWebToolbar.ClientSize.Width;
            if (width < 1) return;
            var monitor = E141AuthorizedVps();
            const int gap = 8;
            Func<Button, int> measure = button => Math.Max(118,
                TextRenderer.MeasureText(button.Text ?? "", button.Font,
                    new Size(2048, 32), TextFormatFlags.NoPadding |
                    TextFormatFlags.SingleLine).Width + 22);
            var resetWidth = measure(_e196ClearBrowserSession);
            var protectWidth = measure(_wmsLogout);
            var monitorWidth = monitor ? measure(_e141WebMonitorButton) : 0;
            var modeWidth = IsHy1Operator() ? 112 : 0;
            var total = modeWidth + resetWidth + protectWidth + (monitor ? monitorWidth + gap : 0) + gap;
            // Keep all actions on a single row; no overlapping anchors at HD/HD+.
            var x = Math.Max(4, width - 12 - total);
            SetD173BoundsIfChanged(_e196ClearBrowserSession, x, 6, resetWidth, 31);
            x += resetWidth + gap;
            if (modeWidth > 0)
            {
                SetD173BoundsIfChanged(_confirmMode,x,8,modeWidth-gap,29);
                x += modeWidth;
            }
            if (monitor)
            {
                SetD173BoundsIfChanged(_e141WebMonitorButton, x, 6, monitorWidth, 31);
                x += monitorWidth + gap;
            }
            SetD173BoundsIfChanged(_wmsLogout, x, 6, protectWidth, 31);
            var titleSpace = Math.Max(0, width - total - 30);
            _wmsWebToolbarTitle.Visible = titleSpace >= 170;
            if (_wmsWebToolbarTitle.Visible)
                SetD173BoundsIfChanged(_wmsWebToolbarTitle, 14, 5, titleSpace, 32);
        }

        private void SizeEmbeddedWmsViewport()
        {
            if (_apiMode) return;
            if (_supraBrowser == null ||
                !_supraBrowser.IsAgentOwnedMode() || !_supraBrowser.HasActiveBrowser())
                return;
            // E174: a background 1s health tick must never manipulate the
            // embedded HWND while the Agent is in tray, minimized or on a
            // different tab. Only an explicitly visible WMS tab owns layout.
            if (!Visible || WindowState == FormWindowState.Minimized ||
                _wmsTabUserHidden || _mainTabs.SelectedTab != _wmsWebTab ||
                !_wmsWebViewport.Visible)
                return;
            if (!_wmsWebViewport.IsHandleCreated || _wmsWebViewport.ClientSize.Width < 1 ||
                _wmsWebViewport.ClientSize.Height < 1) return;
            try
            {
                var attached = _supraBrowser.TryEmbedAgentWindow(
                    _wmsWebViewport.Handle, _wmsWebViewport.ClientSize.Width,
                    _wmsWebViewport.ClientSize.Height);
                _wmsWebEmpty.Visible = !attached;
                if (!attached)
                    _wmsWebEmpty.Text = "Chưa thể ghim Web Agent. Kiểm tra WebView2 Host rồi mở lại tab.";
            }
            catch (Exception ex)
            {
                _wmsWebEmpty.Visible = true;
                _wmsWebEmpty.Text = "Không thể ghim Web Agent vào cửa sổ hiện tại.";
                AgentDiagnostics.Write("E143 WEB_EMBED result=FAIL type=" + ex.GetType().Name);
            }
        }

        private void ActivateEmbeddedWmsTab()
        {
            if (_apiMode) { RenderApi(); return; }
            if (_mainTabs.SelectedTab != _wmsWebTab) return;
            _wmsWebEmpty.Text = "Đang kết nối trình duyệt Agent vào cửa sổ...";
            _wmsWebEmpty.Visible = true;
            SizeEmbeddedWmsViewport();
            // E175: one bounded host paint on an explicit tab activation.
            // Do not repeat redraw on health ticks and never reload live WMS.
            if (_supraBrowser != null && _wmsWebViewport.IsHandleCreated)
                _supraBrowser.InvalidateEmbeddedOnTabActivation(_wmsWebViewport.Handle);
            AgentDiagnostics.Write("E183 WEB_DISPLAY check=DOM_ONLY visual_proof=UNVERIFIED " +
                "native_wake=REQUESTED navigation=NONE");
            D173E196ScheduleVisualProbe("TAB_ACTIVATED");
        }

        private void ToggleSupraBrowserVisibility()
        {
            try
            {
                if (_supraBrowser == null || !_supraBrowser.HasActiveBrowser()) return;
                if (_supraBrowserHidden)
                {
                    const string action = "Hiện Web Confirm";
                    // Tab-level button enforces the same password on reopen.
                    // Avoid prompting a second time through the Overview button.
                    if (!_wmsTabUserHidden &&
                        !VerifyCurrentAgentPasswordForBrowserAction(
                            action,
                            "Nhập mật khẩu Agent hiện tại để hiện Web Confirm.",
                            action))
                        return;
                    if (_supraBrowser.IsAgentOwnedMode())
                    {
                        Ui(() =>
                        {
                            if (_wmsTabUserHidden)
                                ToggleWmsWebTab();
                            else
                            {
                                _mainTabs.SelectedTab = _wmsWebTab;
                                ActivateEmbeddedWmsTab();
                            }
                        });
                    }
                    else _supraBrowser.Show();
                }
                else
                {
                    if (_supraBrowser.IsAgentOwnedMode())
                        Ui(() => _mainTabs.SelectedTab = _overviewPage);
                    // D136: hiding a ready browser is a presentation-only action.
                    // Password remains required for showing, stopping, logout and mode-switch actions.
                    _supraBrowser.Hide();
                }
                RefreshSupraBrowserStatus();
            }
            catch (Exception ex)
            {
                Log("SUPRA_BROWSER visibility fail: " + SafeMessage(ex));
            }
        }

        private void TestSupraBrowser()
        {
            try
            {
                var state = _supraBrowser.RefreshState();
                _supraBrowserReady = state.Ready;
                _supraBrowserHidden = state.Hidden;
                _supraBrowserState = state.State ?? "NOT_OPEN";
                Log("SUPRA_BROWSER check state=" + _supraBrowserState +
                    " ready=" + (_supraBrowserReady ? "1" : "0") +
                    " page=" + (state.Url ?? "") +
                    " search=" + state.SearchCount +
                    " search_exact=" + state.SearchExactCount +
                    " search_decorated=" + state.SearchDecoratedCount +
                    " confirm=" + state.ConfirmCount +
                    " confirm_visible=" + state.ConfirmVisibleCount +
                    " table=" + state.TableCount +
                    " frames=" + state.FrameCount +
                    " loaded=" + (state.PageLoaded ? "1" : "0") +
                    " login_marker=" + (state.LoginMarkerDetected ? "1" : "0") +
                    " session_extract=false direct_wms_api=false");
                RefreshSupraBrowserStatus();
            }
            catch (Exception ex)
            {
                _supraBrowserReady = false;
                _supraBrowserState = "BROWSER_ERROR";
                Log("SUPRA_BROWSER check fail type=" + ex.GetType().Name);
            }
            Ui(() => _wmsStatus.Text = _supraBrowserReady
                ? "Web Confirm sẵn sàng"
                : "Web Confirm: " + BrowserStateLabel(_supraBrowserState));
        }

        

        private void StartupSequence()
        {
            UserStartupRegistration.EnsureRegistered();
            LogNetworkSnapshot("startup");
            RestoreSession();
            AgentBrowserBundle.EnsureBackground(Log);
        }

        private bool TryAutoUpdate(bool startup)
        {
            if (D168NetworkRoute.CurrentNetworkMode() == "OFFICE")
            {
                Log("UPDATE result=SKIP reason=OFFICE_REQUIRES_INTERNET");
                Ui(D173E159ApplyOfficeCapabilityUi);
                return false;
            }
            lock (_sessionLock)
            {
                if (_updateCheckRunning) return false;
                _updateCheckRunning = true;
            }

            try
            {
                if (startup) Log("UPDATE kiểm tra Agent prerelease v" + AgentConfig.AgentBuild + ".");
                Ui(() =>
                {
                    _manualUpdate.Enabled = false;
                    _manualUpdate.Text = "Đang kiểm tra...";
                    _updateStatus.Text = "CHECKING";
                });
                var result = AgentUpdater.CheckAndInstallIfNeeded();
                if (result.InstallStarted)
                {
                    Log(result.Message);
                    Ui(() =>
                    {
                        _relay.Text = "Update: đang cài v" + result.LatestBuild;
                        AgentRuntimeGuard.MarkPlannedExit();
                        _allowExit = true;
                        Close();
                    });
                    return true;
                }
                if (!startup) Log("UPDATE " + result.Message);
                Ui(() => _updateStatus.Text = result.Message);
                return false;
            }
            catch (Exception ex)
            {
                Log("UPDATE chưa thể kiểm tra/cài tự động: " + SafeMessage(ex));
                Ui(() => _updateStatus.Text = "UPDATE_CHECK_FAILED");
                return false;
            }
            finally
            {
                lock (_sessionLock) _updateCheckRunning = false;
                Ui(() =>
                {
                    D173E159ApplyOfficeCapabilityUi();
                });
            }
        }

        private void RestoreSession()
        {
            try
            {
                var stored = LoadStoredSession();
                if (stored == null)
                {
                    SetAgentAuthUi(false);
                    Log("Chưa có phiên ADMIN Agent đã lưu trên Windows user này.");
                    return;
                }
                lock (_sessionLock) _session = stored;
                Log("Đã đọc phiên Agent từ Windows DPAPI; đang xác minh lại quyền ADMIN qua Firebase.");
                RefreshDirect();
                var restored = SnapshotSession();
                var claim = _agentSessionGate.Claim(restored, _agentInstanceId, false);
                if (claim.Conflict || !claim.Claimed)
                    throw new InvalidOperationException("Tài khoản ADMIN đang được Agent khác sử dụng.");
                Ui(() =>
                {
                    _identity.Text = "Agent: " + Environment.MachineName + " / " + CurrentSessionUser();
                    _listen.Enabled = false;
                    _testOffice.Enabled = true;
                });
                SetAgentAuthUi(true);
                SetProbeButtonsEnabled(true);
                Log("Khôi phục ADMIN Agent PASS.");
                Log("AGENT_LOG session=RESTORED user=" + (restored.AppUserId ?? "") +
                    " machine=" + Environment.MachineName + " instance=" + Short(_agentInstanceId));
                ActivateRelayRuntime();
                Task.Run(() =>
                {
                    _agentLogBridge.TryFlushPendingCrash();
                    _agentLogBridge.TryQueueScheduledSnapshot();
                    RefreshSupraBrowserStatus();
                });
            }
            catch (Exception ex)
            {
                ClearStoredSession();
                lock (_sessionLock) _session = null;
            DropApi(); _apiMode=false; Ui(() => { _apiText.Clear(); _apiText.ClearUndo(); RenderApi(); });
                Ui(() =>
                {
                    _identity.Text = "Agent: cần đăng nhập quản trị";
                    _listen.Enabled = false;
                    _testOffice.Enabled = false;
                });
                SetAgentAuthUi(false);
                SetProbeButtonsEnabled(false);
                Log("Phiên Agent cũ bị loại; cần đăng nhập lại bằng tài khoản quản trị: " + SafeMessage(ex));
            }
        }

        private static bool IsAgentOperatorRole(string role, string baseRole)
        {
            return
                (string.Equals(role, "ADMIN", StringComparison.Ordinal) &&
                 string.Equals(baseRole, "ADMIN", StringComparison.Ordinal)) ||
                (string.Equals(role, "PICKPACK_ADMIN", StringComparison.Ordinal) &&
                 string.Equals(baseRole, "PICKPACK_ADMIN", StringComparison.Ordinal));
        }

        private static string AgentRoleLabel(string role)
        {
            if (string.Equals(role, "PICKPACK_ADMIN", StringComparison.Ordinal)) return "Quản trị Pick Pack";
            if (string.Equals(role, "ADMIN", StringComparison.Ordinal)) return "Quản trị Invent";
            return "Quản trị";
        }

        private static string ResolveAgentFirebaseEmail(string identifier, string role)
        {
            var value = (identifier ?? "").Trim().ToLowerInvariant();
            if (value.Length == 0) throw new InvalidOperationException("Nhập tài khoản Agent.");
            if (!Regex.IsMatch(value, "^[a-z0-9._-]{1,64}$"))
                throw new InvalidOperationException("Tài khoản Agent không hợp lệ.");
            var seed = Regex.Replace(value, "[^a-z0-9._-]", "-").Trim('-');
            if (seed.Length > 44) seed = seed.Substring(0, 44);
            if (seed.Length == 0) throw new InvalidOperationException("Tài khoản Agent không hợp lệ.");

            var prefix = string.Equals(role, "PICKPACK_ADMIN", StringComparison.Ordinal)
                ? "pickpack_admin"
                : "admin";
            return prefix + "." + seed + "@auth.supra.invalid";
        }

        private AgentSession FirebasePasswordLoginForRole(string identifier, string password, string expectedRole)
        {
            var email = ResolveAgentFirebaseEmail(identifier, expectedRole);
            var url = "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" +
                      Uri.EscapeDataString(AgentConfig.FirebaseApiKey);
            var payload = _json.Serialize(new Dictionary<string, object>
            {
                { "email", email },
                { "password", password },
                { "returnSecureToken", true }
            });
            // D158 hotfix: a 400 here is a role/credential probe miss until both
            // allowed Agent role forms have failed. Do not emit a false error bundle.
            var root = Map(_json.DeserializeObject(RequestJson("POST", url, payload, "application/json", true)));
            var idToken = MapString(root, "idToken");
            var refreshToken = MapString(root, "refreshToken");
            var expires = ParseInt(root, "expiresIn", 3600);
            var firebaseUid = MapString(root, "localId");
            if (string.IsNullOrWhiteSpace(firebaseUid)) firebaseUid = FirebaseUidFromIdToken(idToken);
            var audience = FirebaseAudienceFromIdToken(idToken);
            var tokenRole = FirebaseClaimFromIdToken(idToken, "app_role");
            var tokenBaseRole = FirebaseClaimFromIdToken(idToken, "app_base_role");
            var tokenAppUser = FirebaseClaimFromIdToken(idToken, "app_user_id");

            if (!string.Equals(audience, AgentConfig.FirebaseProjectId, StringComparison.Ordinal))
                throw new InvalidOperationException("Firebase token sai project audience.");
            if (!string.Equals(tokenRole, expectedRole, StringComparison.Ordinal) ||
                !string.Equals(tokenBaseRole, expectedRole, StringComparison.Ordinal) ||
                !IsAgentOperatorRole(tokenRole, tokenBaseRole) ||
                string.IsNullOrWhiteSpace(tokenAppUser))
                throw new InvalidOperationException("Tài khoản không có quyền Agent hợp lệ.");

            return new AgentSession
            {
                IdToken = idToken,
                RefreshToken = refreshToken,
                UserId = firebaseUid,
                AppUserId = tokenAppUser,
                LoginName = identifier.Trim(),
                Role = tokenRole,
                BaseRole = tokenBaseRole,
                ExpiresUtc = DateTime.UtcNow.AddSeconds(Math.Max(60, expires))
            };
        }

        private AgentSession FirebasePasswordLoginDirect(string identifier, string password)
        {
            if (string.IsNullOrWhiteSpace(password))
                throw new InvalidOperationException("Nhập mật khẩu Agent.");

            Log("Firebase Agent login START host=identitytoolkit.googleapis.com network_class=LOCAL");
            var preferredRole = LoadAgentRoleHint(identifier);
            var roles = string.Equals(preferredRole, "PICKPACK_ADMIN", StringComparison.Ordinal)
                ? new[] { "PICKPACK_ADMIN", "ADMIN" }
                : new[] { "ADMIN", "PICKPACK_ADMIN" };

            RelayHttpException firstCredentialFailure = null;
            foreach (var role in roles)
            {
                try
                {
                    var session = FirebasePasswordLoginForRole(identifier, password, role);
                    SaveAgentRoleHint(identifier, role);
                    return session;
                }
                catch (RelayHttpException ex)
                {
                    if (ex.StatusCode != 400) throw;
                    if (firstCredentialFailure == null) firstCredentialFailure = ex;
                    AgentDiagnostics.Write("AUTH ROLE_PROBE result=MISS role=" + role);
                }
            }

            // Both valid Agent role identities rejected the credential. This is the
            // single canonical login error; probe misses above stay diagnostic-only.
            AgentDiagnostics.Write("AUTH LOGIN result=FAIL reason=CREDENTIAL_OR_ROLE");
            throw firstCredentialFailure ?? new RelayHttpException(400, "Agent login rejected.", "Firebase Agent login");
        }

        private void PairLogin()
        {
            string email = "", password = "";
            UiSync(() =>
            {
                email = _username.Text.Trim();
                password = _password.Text;
                _password.Clear();
                _pair.Enabled = false;
            });
            if (email.Length == 0 || password.Length == 0)
            {
                Log("Nhập tài khoản Quản trị Invent hoặc Quản trị Pick Pack và mật khẩu.");
                Ui(() => {
                    _pair.Enabled = true;
                    _agentAuthStatus.Text = "Vui lòng nhập đủ tài khoản và mật khẩu.";
                    _agentAuthStatus.Visible = true;
                });
                return;
            }

            var loginFailure = "";
            try
            {
                LogNetworkSnapshot("admin-firebase-login");
                var privilegedOneTime = IsD165OneTimeAgentLogin(email);
                var next = privilegedOneTime
                    ? D165PrivilegedAgentLogin(email, password)
                    : FirebasePasswordLoginDirect(email, password);
                var claim = _agentSessionGate.Claim(next, _agentInstanceId, false);
                if (claim.Conflict)
                {
                    var proceed = false;
                    UiSync(() =>
                    {
                        proceed = MessageBox.Show(
                            "Tài khoản này đang đăng nhập trên Agent khác.\r\n\r\n" +
                            "Nếu tiếp tục, Agent cũ sẽ mất quyền xác nhận đơn. Web và App vẫn giữ nguyên.\r\n\r\n" +
                            "Tiếp tục đăng nhập Agent này?",
                            "Xác nhận thay thế Agent",
                            MessageBoxButtons.YesNo,
                            MessageBoxIcon.Warning) == DialogResult.Yes;
                    });
                    if (!proceed)
                    {
                        Log("Firebase Agent login CANCEL same-channel-conflict=true");
                        return;
                    }
                    claim = _agentSessionGate.Claim(next, _agentInstanceId, true);
                }
                if (!claim.Claimed)
                    throw new InvalidOperationException("Không giành được phiên Agent.");

                lock (_sessionLock) _session = next;
                ResetD173LocalAgentActivity();
                SaveStoredSession(next);
                if (privilegedOneTime)
                {
                    try { if (File.Exists(ExitVerifierFile)) File.Delete(ExitVerifierFile); } catch { }
                }
                else
                {
                    ExitAuthorization.SaveVerifier(ExitVerifierFile, next.AppUserId, password);
                }
                Ui(() =>
                {
                    _password.Clear();
                    _identity.Text = "Agent: " + Environment.MachineName + " / " + CurrentSessionUser();
                    _listen.Enabled = false;
                    _testOffice.Enabled = true;
                });
                SetAgentAuthUi(true);
                SetProbeButtonsEnabled(true);
                Log(
                    "Agent Firebase login PASS user=" + next.AppUserId +
                    " machine=" + Environment.MachineName +
                    " instance=" + Short(_agentInstanceId) +
                    " firebase_uid=" + Fingerprint(next.UserId)
                );
                Log("AGENT_LOG session=LOGIN user=" + (next.AppUserId ?? "") +
                    " role=" + (next.Role ?? "") +
                    " machine=" + Environment.MachineName +
                    " instance=" + Short(_agentInstanceId));
                ActivateRelayRuntime();
                Task.Run(() =>
                {
                    _agentLogBridge.TryFlushPendingCrash();
                    _agentLogBridge.TryQueueScheduledSnapshot();
                    RefreshSupraBrowserStatus();
                });
            }
            catch (Exception ex)
            {
                loginFailure = SafeMessage(ex);
                Log("D165 AGENT_LOGIN result=FAIL type=" + ex.GetType().Name + " detail=" + loginFailure);
            }
            finally
            {
                password = null;
                SetAgentAuthUi(HasAgentSession());
                if (!string.IsNullOrWhiteSpace(loginFailure))
                {
                    var safeFailure = loginFailure;
                    Ui(() =>
                    {
                        _agentAuthStatus.Text = "Đăng nhập thất bại: " + safeFailure;
                        _agentAuthStatus.ForeColor = Color.FromArgb(180, 76, 60);
                        _agentAuthStatus.Visible = true;
                        MessageBox.Show(this,
                            "Không thể đăng nhập Agent.\r\n" + safeFailure +
                            "\r\nTài khoản vẫn được giữ để thử lại; chỉ mật khẩu đã được xóa.",
                            "Đăng nhập Agent không thành công",
                            MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    });
                }
            }
        }

        private bool HasAgentSession()
        {
            lock (_sessionLock) return _session != null && !string.IsNullOrWhiteSpace(_session.RefreshToken);
        }

        private void SetAgentAuthUi(bool authenticated)
        {
            string loginName = "";
            string appUser = "";
            string role = "";
            lock (_sessionLock)
            {
                if (_session != null)
                {
                    loginName = _session.LoginName ?? "";
                    appUser = _session.AppUserId ?? "";
                    role = _session.Role ?? "";
                }
            }

            // D123: SetAgentAuthUi is called from startup/login/session-recovery worker tasks.
            // Every WinForms mutation, including the D119 layout/column sizing path, must
            // execute on the UI thread. Cross-thread DataGridView AutoResize was able to
            // deadlock the window after the UI had already rendered.
            Ui(() =>
            {
                _username.Enabled = !authenticated;
                _password.Enabled = !authenticated;
                _pair.Enabled = !authenticated;
                _logout.Enabled = authenticated;
                _pair.Text = authenticated ? "Đã xác minh Agent" : "Đăng nhập Agent";
                if (authenticated && !string.IsNullOrWhiteSpace(loginName))
                    _username.Text = loginName;
                if (!authenticated)
                {
                    // Keep the username visible after a failed attempt; never
                    // retain the proof (OTP/emergency/ordinary password).
                    _password.Clear();
                }
                _agentAuthStatus.Text = authenticated
                    ? "Hệ thống Agent: ĐÃ ĐĂNG NHẬP" + (string.IsNullOrWhiteSpace(appUser) ? "" : " · " + appUser)
                    : "Hệ thống Agent: CHƯA ĐĂNG NHẬP";
                _agentAuthStatus.ForeColor = authenticated
                    ? Color.FromArgb(35, 122, 76)
                    : Color.FromArgb(180, 76, 60);
                if (!authenticated) _autoAgentBrowserSuppressedByUser = false;
                _agentCardTitle.Text = authenticated
                    ? "Hệ thống Agent | Sẵn sàng | " +
                      (string.IsNullOrWhiteSpace(loginName) ? appUser : loginName) +
                      " | " + AgentRoleLabel(role)
                    : "Hệ thống Agent | Chưa đăng nhập";
                if (_supraCard != null)
                {
                    _supraCard.Enabled = authenticated;
                    if (!authenticated)
                    {
                        _wmsStatus.Text = "Web Confirm: chờ xác minh Agent";
                        _wmsCapture.Enabled = false;
                        _wmsDesktop.Enabled = false;
                        _wmsTest.Enabled = false;
                    }
                }
                ApplyD119AuthenticatedLayout(authenticated);
                UpdateD129AgentHeader();
                UpdateD129SupraUi();
                UpdateD129PicklistReadinessUi();
                UpdateD173VpsUsageVisibility(authenticated, loginName, appUser);
            });
        }

        private void RequestProtectedAgentLogout()
        {
            if (!VerifyCurrentAgentPasswordForAction(
                "Đăng xuất Agent",
                "Nhập mật khẩu xác nhận. admin/tamnv2 dùng mã một lần hoặc mật khẩu khẩn cấp; VPS dùng mã email hoặc mã xác thực theo thời gian.",
                "Đăng xuất",
                "Mật khẩu xác nhận không đúng. Phiên Agent vẫn được giữ nguyên."))
                return;
            Task.Run(() => LogoutAgent());
        }

        private void LogoutAgent()
        {
            string previousUser = "";
            try
            {
                var current = SnapshotSession();
                previousUser = current.AppUserId ?? "";
            }
            catch { }

            AgentSession releasing = null;
            try { releasing = SnapshotSession(); } catch { }
            try
            {
                Log("AGENT_LOGOUT user=" + previousUser +
                    " machine=" + Environment.MachineName +
                    " instance=" + Short(_agentInstanceId));
                _agentLogBridge.SealLogoutAndFlush(releasing);
            }
            catch { }
            try { StopListening(); } catch { }
            try { StopD134AgentSync(); } catch { }
            try { if (releasing != null) _agentSessionGate.Release(releasing, _agentInstanceId); } catch { }
            lock (_sessionLock) _session = null;
            DropApi(); _apiMode=false; Ui(() => { _apiText.Clear(); _apiText.ClearUndo(); RenderApi(); });
            ResetD173LocalAgentActivity();
            ClearStoredSession();
            AgentRuntimeGuard.MarkPlannedExit();
            try { if (File.Exists(ExitVerifierFile)) File.Delete(ExitVerifierFile); } catch { }

            Ui(() =>
            {
                _identity.Text = "Agent: cần đăng nhập quản trị";
                _relay.Text = "Chế độ nhận tin từ PDA: Chưa đăng nhập | Wi-Fi hiện tại: " + _currentWifiName;
                _listen.Enabled = false;
                _testOffice.Enabled = false;
                _wmsStatus.Text = "Chưa mở Web Confirm";
                _supraInfo.Text = "Chưa có Web Confirm đang chạy";
            });
            SetAgentAuthUi(false);
            SetProbeButtonsEnabled(false);
            Log("Agent logout PASS previous_user=" + previousUser + " stored_session=cleared");
        }

        private void ProbeFirebaseAuth()
        {
            SetProbeButtonsEnabled(false);
            try
            {
                LogNetworkSnapshot("probe-auth");
                var started = Stopwatch.StartNew();
                RefreshDirect();
                started.Stop();
                var result = new TransportProbeResult
                {
                    Name = "AUTH",
                    Result = "PASS",
                    StatusCode = 200,
                    ElapsedMs = started.ElapsedMilliseconds,
                    RequestedHost = "securetoken.googleapis.com",
                    FinalHost = "securetoken.googleapis.com",
                    ContentType = "application/json"
                };
                LogProbeResult(result);
                Ui(() => _relay.Text = "Probe Auth: PASS");
            }
            catch (Exception ex)
            {
                Log("PROBE AUTH result=TRANSPORT_FAIL detail=" + SafeMessage(ex));
                Ui(() => _relay.Text = "Probe Auth: FAIL");
            }
            finally
            {
                SetProbeButtonsEnabled(true);
            }
        }

        private void ProbeRtdb()
        {
            RunSingleProbe("RTDB", () =>
            {
                EnsureFreshToken();
                var session = SnapshotSession();
                return ProbeHttp("RTDB", JobsUrl(session) + "&shallow=true", null);
            });
        }

        private void ProbeFirestore()
        {
            RunSingleProbe("FIRESTORE", () =>
            {
                EnsureFreshToken();
                var session = SnapshotSession();
                return ProbeHttp("FIRESTORE", AgentConfig.FirestoreRelayCollectionUrl + "?pageSize=1", session.IdToken);
            });
        }

        private void ProbeAppsScript()
        {
            SetProbeButtonsEnabled(false);
            try
            {
                LogNetworkSnapshot("probe-apps-script");
                var web = ProbeHttp("APPS_WEB", AgentConfig.AppsScriptWebProbeUrl, null);
                var api = ProbeHttp("APPS_API", AgentConfig.AppsScriptApiProbeUrl, null);
                LogProbeResult(web);
                LogProbeResult(api);
                Ui(() => _relay.Text = "Probe Apps Script: " + web.Result + " / " + api.Result);
            }
            catch (Exception ex)
            {
                Log("PROBE APPS_SCRIPT result=TRANSPORT_FAIL detail=" + SafeMessage(ex));
                Ui(() => _relay.Text = "Probe Apps Script: FAIL");
            }
            finally
            {
                SetProbeButtonsEnabled(true);
            }
        }

        private void ProbeSheets()
        {
            RunSingleProbe("SHEETS", () => ProbeHttp("SHEETS", AgentConfig.SheetsProbeUrl, null));
        }

        private void ProbeDrive()
        {
            RunSingleProbe("DRIVE", () => ProbeHttp("DRIVE", AgentConfig.DriveProbeUrl, null));
        }

        private void ProbeAllTransports()
        {
            SetProbeButtonsEnabled(false);
            var results = new List<TransportProbeResult>();
            try
            {
                LogNetworkSnapshot("probe-all");
                Log("PROBE ALL START network_class=LOCAL");

                try
                {
                    var started = Stopwatch.StartNew();
                    RefreshDirect();
                    started.Stop();
                    results.Add(new TransportProbeResult
                    {
                        Name = "AUTH",
                        Result = "PASS",
                        StatusCode = 200,
                        ElapsedMs = started.ElapsedMilliseconds,
                        RequestedHost = "securetoken.googleapis.com",
                        FinalHost = "securetoken.googleapis.com",
                        ContentType = "application/json"
                    });
                }
                catch (Exception ex)
                {
                    Log("PROBE AUTH result=TRANSPORT_FAIL detail=" + SafeMessage(ex));
                    results.Add(new TransportProbeResult
                    {
                        Name = "AUTH",
                        Result = "TRANSPORT_FAIL",
                        StatusCode = 0,
                        ElapsedMs = -1,
                        RequestedHost = "securetoken.googleapis.com",
                        FinalHost = "",
                        ContentType = ""
                    });
                }

                AgentSession session = null;
                try { session = SnapshotSession(); } catch { }

                if (session != null)
                {
                    results.Add(ProbeHttp("RTDB", JobsUrl(session) + "&shallow=true", null));
                    results.Add(ProbeHttp("FIRESTORE", AgentConfig.FirestoreProbeUrl, session.IdToken));
                }
                else
                {
                    results.Add(new TransportProbeResult { Name = "RTDB", Result = "NO_SESSION", ElapsedMs = -1 });
                    results.Add(new TransportProbeResult { Name = "FIRESTORE", Result = "NO_SESSION", ElapsedMs = -1 });
                }

                results.Add(ProbeHttp("APPS_WEB", AgentConfig.AppsScriptWebProbeUrl, null));
                results.Add(ProbeHttp("APPS_API", AgentConfig.AppsScriptApiProbeUrl, null));
                results.Add(ProbeHttp("SHEETS", AgentConfig.SheetsProbeUrl, null));
                results.Add(ProbeHttp("DRIVE", AgentConfig.DriveProbeUrl, null));

                foreach (var result in results) LogProbeResult(result);
                Log("PROBE SUMMARY network_class=LOCAL " + string.Join(" | ", results.ConvertAll(x => x.Summary()).ToArray()));
                Ui(() => _relay.Text = "Probe xong · xem log");
            }
            catch (Exception ex)
            {
                Log("PROBE ALL unexpected_fail detail=" + SafeMessage(ex));
                Ui(() => _relay.Text = "Probe: lỗi · xem log");
            }
            finally
            {
                SetProbeButtonsEnabled(true);
            }
        }

        private void RunSingleProbe(string label, Func<TransportProbeResult> action)
        {
            SetProbeButtonsEnabled(false);
            try
            {
                LogNetworkSnapshot("probe-" + label.ToLowerInvariant());
                var result = action();
                LogProbeResult(result);
                Ui(() => _relay.Text = "Probe " + label + ": " + result.Result);
            }
            catch (Exception ex)
            {
                Log("PROBE " + label + " result=TRANSPORT_FAIL detail=" + SafeMessage(ex));
                Ui(() => _relay.Text = "Probe " + label + ": FAIL");
            }
            finally
            {
                SetProbeButtonsEnabled(true);
            }
        }

        private TransportProbeResult ProbeHttp(string name, string url, string bearerToken)
        {
            var started = Stopwatch.StartNew();
            var requested = new Uri(url);
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Accept = "application/json,text/plain,text/html;q=0.8,*/*;q=0.5";
            req.UserAgent = "SUPRA-Inventory-Relay-Test/1.3";
            req.Timeout = 10000;
            req.ReadWriteTimeout = 10000;
            req.AllowAutoRedirect = true;
            req.KeepAlive = false;
            if (!string.IsNullOrWhiteSpace(bearerToken))
                req.Headers[HttpRequestHeader.Authorization] = "Bearer " + bearerToken;

            try
            {
                using (var response = (HttpWebResponse)req.GetResponse())
                {
                    var sample = ReadProbeSample(response.GetResponseStream());
                    started.Stop();
                    return BuildProbeResult(
                        name,
                        (int)response.StatusCode,
                        started.ElapsedMilliseconds,
                        requested.Host,
                        response.ResponseUri == null ? "" : response.ResponseUri.Host,
                        response.ContentType,
                        sample,
                        null
                    );
                }
            }
            catch (WebException ex)
            {
                started.Stop();
                var response = ex.Response as HttpWebResponse;
                if (response == null)
                {
                    return new TransportProbeResult
                    {
                        Name = name,
                        Result = "TRANSPORT_FAIL",
                        StatusCode = 0,
                        ElapsedMs = started.ElapsedMilliseconds,
                        RequestedHost = requested.Host,
                        FinalHost = "",
                        ContentType = ""
                    };
                }

                var status = (int)response.StatusCode;
                var finalHost = response.ResponseUri == null ? "" : response.ResponseUri.Host;
                var contentType = response.ContentType ?? "";
                var sample = "";
                try
                {
                    using (response)
                        sample = ReadProbeSample(response.GetResponseStream());
                }
                catch { }

                return BuildProbeResult(
                    name,
                    status,
                    started.ElapsedMilliseconds,
                    requested.Host,
                    finalHost,
                    contentType,
                    sample,
                    ex.Status.ToString()
                );
            }
        }

        private TransportProbeResult BuildProbeResult(
            string name,
            int statusCode,
            long elapsedMs,
            string requestedHost,
            string finalHost,
            string contentType,
            string bodySample,
            string transportStatus)
        {
            var result = "HTTP_ERROR";
            if (LooksLikeCorporateProxyBlock(bodySample))
                result = "PROXY_BLOCK";
            else if (statusCode >= 200 && statusCode < 400)
                result = "PASS";
            else if (statusCode == 401)
                result = "AUTH_REQUIRED";
            else if (IsGoogleHost(requestedHost) || IsGoogleHost(finalHost))
                result = "GOOGLE_REACHABLE";
            else if (!string.IsNullOrWhiteSpace(transportStatus))
                result = "HTTP_ERROR";

            var probe = new TransportProbeResult
            {
                Name = name,
                Result = result,
                StatusCode = statusCode,
                ElapsedMs = elapsedMs,
                RequestedHost = requestedHost ?? "",
                FinalHost = finalHost ?? "",
                ContentType = contentType ?? ""
            };

            if (result == "PROXY_BLOCK")
            {
                AgentDiagnostics.Write(
                    "PROBE PROXY_BLOCK name=" + name +
                    " category=" + ProxyCategory(bodySample) +
                    " rule=" + ProxyRule(bodySample));
            }
            return probe;
        }

        private void LogProbeResult(TransportProbeResult result)
        {
            if (result == null) return;
            Log(
                "PROBE " + result.Name +
                " result=" + result.Result +
                " http=" + result.StatusCode +
                " requested_host=" + (result.RequestedHost ?? "") +
                " final_host=" + (result.FinalHost ?? "") +
                " content_type=" + SafeProbeToken(result.ContentType) +
                " ms=" + result.ElapsedMs
            );
        }

        private static string ReadProbeSample(Stream stream)
        {
            if (stream == null) return "";
            try
            {
                using (var reader = new StreamReader(stream))
                {
                    var buffer = new char[8192];
                    var read = reader.ReadBlock(buffer, 0, buffer.Length);
                    return read <= 0 ? "" : new string(buffer, 0, read);
                }
            }
            catch
            {
                return "";
            }
        }

        private static bool LooksLikeCorporateProxyBlock(string body)
        {
            if (string.IsNullOrWhiteSpace(body)) return false;
            return body.IndexOf("Cảnh báo truy cập Website", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   body.IndexOf("URLBlocked.html", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   body.IndexOf("/mwg-internal/", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   body.IndexOf("Block All Other connect form Store", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static string ProxyCategory(string body)
        {
            if (string.IsNullOrWhiteSpace(body)) return "unknown";
            if (body.IndexOf("Software/Hardware", StringComparison.OrdinalIgnoreCase) >= 0) return "Software/Hardware";
            return "unknown";
        }

        private static string ProxyRule(string body)
        {
            if (string.IsNullOrWhiteSpace(body)) return "unknown";
            if (body.IndexOf("Block All Other connect form Store", StringComparison.OrdinalIgnoreCase) >= 0)
                return "Block_All_Other_connect_form_Store";
            return "unknown";
        }

        private static bool IsGoogleHost(string host)
        {
            if (string.IsNullOrWhiteSpace(host)) return false;
            var value = host.Trim().ToLowerInvariant();
            return value == "google.com" ||
                   value.EndsWith(".google.com", StringComparison.Ordinal) ||
                   value == "googleapis.com" ||
                   value.EndsWith(".googleapis.com", StringComparison.Ordinal) ||
                   value == "googleusercontent.com" ||
                   value.EndsWith(".googleusercontent.com", StringComparison.Ordinal);
        }

        private static string SafeProbeToken(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return "";
            return Regex.Replace(value, "[^A-Za-z0-9._+;=/-]", "_").Substring(0, Math.Min(96, value.Length));
        }

        private void TestOffice()
        {
            Ui(() =>
            {
                _testOffice.Enabled = false;
                _relay.Text = "Relay: đang kiểm tra Google...";
            });
            LogNetworkSnapshot("office-check");

            try
            {
                RefreshDirect();
                Ui(() => _relay.Text = "Relay: Google OK · đang kiểm tra Firestore...");
                var session = SnapshotSession();
                var result = ProbeHttp("FIRESTORE_RELAY", AgentConfig.FirestoreRelayCollectionUrl + "?pageSize=1", session.IdToken);
                LogProbeResult(result);

                if (result.Result == "PASS")
                {
                    Ui(() => _relay.Text = "Relay: FIRESTORE PASS / Office");
                    Log("OFFICE PASS network_class=OFFICE instance=" + Short(_agentInstanceId) + " firestore_ms=" + result.ElapsedMs + ".");
                }
                else if (result.Result == "PROXY_BLOCK")
                {
                    Ui(() => _relay.Text = "Relay: OFFICE PROXY BLOCK / Firestore");
                    Log("OFFICE PROXY_BLOCK FIRESTORE http=" + result.StatusCode + " host=" + result.FinalHost + ".");
                }
                else
                {
                    Ui(() => _relay.Text = "Relay: Firestore " + result.Result + " / HTTP " + result.StatusCode);
                    Log("OFFICE FIRESTORE_FAIL result=" + result.Result + " http=" + result.StatusCode + ".");
                }
            }
            catch (Exception ex)
            {
                Ui(() => _relay.Text = "Relay: lỗi mạng/transport");
                Log("OFFICE TRANSPORT_FAIL " + SafeMessage(ex));
            }
            finally
            {
                Ui(() => _testOffice.Enabled = true);
            }
        }

        private FirestoreConfirmationOutcome ProcessFirestoreConfirmation(FirestoreConfirmationWorkItem work)
        {
            var results = ProcessFirestoreConfirmations(
                new List<FirestoreConfirmationWorkItem> { work },
                null);
            FirestoreConfirmationOutcome outcome;
            return work != null &&
                   results.TryGetValue(work.RequestId ?? "", out outcome) &&
                   outcome != null
                ? outcome
                : new FirestoreConfirmationOutcome { Result = "CONFIRM_ERROR" };
        }

        private Dictionary<string, FirestoreConfirmationOutcome> ProcessFirestoreConfirmations(
            List<FirestoreConfirmationWorkItem> works,
            Action<string, FirestoreConfirmationOutcome> terminalCallback)
        {
            // D167: do not mistake an idle manual grid for an idle PRIMARY.
            // The PDA relay's D160 automatic pipeline also owns the live Confirm tab.
            Interlocked.Increment(ref _d167AutomaticConfirmRunning);
            try { return ProcessFirestoreConfirmationsD160(works, terminalCallback); }
            finally { Interlocked.Decrement(ref _d167AutomaticConfirmRunning); }
        }

        private static bool IsSafeBrowserFailure(SupraBrowserConfirmResult result)
        {
            if (result == null) return false;
            if (string.Equals(result.Result, "EXACT_CODE_NOT_RESOLVED", StringComparison.Ordinal) ||
                string.Equals(result.Result, "AMBIGUOUS_PICKLIST", StringComparison.Ordinal))
                return true;

            if (!string.Equals(result.Result, "CONFIRM_REJECTED", StringComparison.Ordinal))
                return false;

            switch (result.Detail ?? "")
            {
                case "ROW_NOT_FOUND":
                case "ROW_AMBIGUOUS":
                case "CHECKBOX_NOT_UNIQUE":
                case "CHECKBOX_DISABLED":
                case "CHECKBOX_VERIFY_FAILED":
                case "CONFIRM_BUTTON_NOT_UNIQUE":
                case "CONFIRM_BUTTON_DISABLED":
                case "PAGE_NOT_READY":
                case "ROW_CHANGED":
                    return true;
                default:
                    return false;
            }
        }

        private bool ProbeSupraBrowserForTakeover()
        {
            if (_apiMode) return ApiReady();
            // Preserve the accepted v90 automatic failover latency path. D157 real-F5
            // proof is injected separately and is used only for operator-targeted handoff.
            try
            {
                RefreshSupraBrowserStatus();
                return HasReadyConfirmBrowser();
            }
            catch (Exception ex)
            {
                Log("SUPRA_BROWSER takeover readiness fail type=" + ex.GetType().Name);
                return false;
            }
        }

        

        private void StartListening()
        {
            try { SnapshotSession(); } catch { Log("Chưa ghép Agent."); return; }
            // D161 v108: authenticated Agent transport must remain alive even while
            // Web Confirm is preparing/not-ready so requests can reach History and
            // terminate explicitly as WMS_SESSION_REQUIRED without WMS mutation.
            if (!HasAgentSession()) return;
            if (_listenCts != null) return;
            StartLeaderCoordination();
            _listenCts = new CancellationTokenSource();
            Ui(() =>
            {
                _listen.Text = "Dừng nghe";
                SetRelayTransportState("đang kết nối Firestore...");
            });
            var token = _listenCts.Token;
            Task.Run(() =>
            {
                var restartCount = 0;
                while (!token.IsCancellationRequested)
                {
                    try
                    {
                        var transport = new FirestoreConfirmationTransport(
                            SnapshotSession,
                            EnsureFreshToken,
                            _agentInstanceId,
                            GetSsid,
                            Log,
                            Audit,
                            () =>
                            {
                                MarkD157BusinessActivity();
                                RecordD158PdaRequest();
                                Ui(() => RefreshAgentRequestMetrics());
                            },
                            () =>
                            {
                                MarkD157BusinessActivity();
                                RecordD158AgentResponse();
                                Ui(() => RefreshAgentRequestMetrics());
                            },
                            (dayKey, outcome) => ApplyD135DurableCounterAck(dayKey, outcome),
                            state => SetRelayTransportState(state),
                            ProcessFirestoreConfirmations,
                            (items, reason, removedSessionsJson) => Ui(() => ApplyEventDrivenPickerPresence(items, reason, removedSessionsJson)),
                            work => Ui(() => ApplyPickerRequestActivity(work)),
                            (work, outcome) => Ui(() => ApplyD173PickerTerminalActivity(work, outcome)),
                            _leaderCoordinator,
                            IsBusinessAllowed,
                            HasActivePdaForRelay,
                            healthy =>
                            {
                                var coordinator = _leaderCoordinator;
                                if (coordinator != null) coordinator.ReportRelayPoll(healthy);
                                var recovered = healthy && !_relayPollHealthyObserved;
                                _relayPollHealthyObserved = healthy;
                                if (coordinator != null && coordinator.IsLeader)
                                {
                                    Ui(() =>
                                    {
                                        _identity.Text =
                                            "Agent: " + Environment.MachineName + " / " + CurrentSessionUser() +
                                            (healthy ? " / ACTIVE" : " / ACTIVE · FIRESTORE OFFLINE");
                                        if (recovered) RefreshD119OperationalViews(true);
                                    });
                                }
                            });
                        _d169LiveConfirmTransport = transport;
                        try { transport.Run(token); }
                        finally { _d169LiveConfirmTransport = null; }
                        if (token.IsCancellationRequested) break;
                        throw new InvalidOperationException("Firestore confirmation transport exited unexpectedly.");
                    }
                    catch (Exception ex)
                    {
                        if (token.IsCancellationRequested) break;
                        restartCount++;
                        _relayPollHealthyObserved = false;
                        try
                        {
                            var coordinator = _leaderCoordinator;
                            if (coordinator != null) coordinator.ReportRelayPoll(false);
                        }
                        catch { }
                        Log("FIRESTORE transport supervisor restart=" + restartCount +
                            " type=" + ex.GetType().Name + " detail=" + SafeMessage(ex));
                        var backoff = Math.Min(5000, 500 * Math.Max(1, restartCount));
                        if (token.WaitHandle.WaitOne(backoff)) break;
                    }
                }
            }, token);
        }

        private void StopListening()
        {
            var cts = _listenCts; _listenCts = null;
            try { if (cts != null) cts.Cancel(); } catch { }
            try { if (cts != null) cts.Dispose(); } catch { }
            StopLeaderCoordination();
            Ui(() =>
            {
                _listen.Text = "Nghe relay";
                if (_allowExit) return;
                SetRelayTransportState("đã dừng");
            });
        }

        private void EnsureFreshToken()
        {
            var s = SnapshotSession();
            if (s.ExpiresUtc > DateTime.UtcNow.AddMinutes(2)) return;
            try
            {
                RefreshDirect();
            }
            catch (Exception ex)
            {
                if (IsDefinitiveAgentAuthFailure(ex))
                    ExpireAgentSession("Phiên Agent đã hết hạn hoặc bị thu hồi. Vui lòng đăng nhập lại.");
                throw;
            }
        }

        private static bool IsDefinitiveAgentAuthFailure(Exception ex)
        {
            var relay = ex as RelayHttpException;
            if (relay != null && (relay.StatusCode == 400 || relay.StatusCode == 401 || relay.StatusCode == 403))
            {
                var detail = (relay.Detail ?? "").ToUpperInvariant();
                if (detail.Contains("INVALID_REFRESH_TOKEN") ||
                    detail.Contains("INVALID_GRANT") ||
                    detail.Contains("TOKEN_EXPIRED") ||
                    detail.Contains("USER_DISABLED") ||
                    detail.Contains("INVALID_ID_TOKEN") ||
                    detail.Contains("CREDENTIAL_TOO_OLD"))
                    return true;
            }

            var invalid = ex as InvalidOperationException;
            if (invalid == null) return false;
            var message = (invalid.Message ?? "").ToUpperInvariant();
            return message.Contains("KHÔNG CÒN QUYỀN") ||
                   message.Contains("SAI PROJECT AUDIENCE") ||
                   message.Contains("KHÔNG TRẢ PHIÊN FIREBASE HỢP LỆ");
        }

        private void ExpireAgentSession(string reason)
        {
            if (!HasAgentSession()) return;
            try { StopListening(); } catch { }
            try { StopD134AgentSync(); } catch { }
            lock (_sessionLock) _session = null;
            DropApi(); _apiMode=false; Ui(() => { _apiText.Clear(); _apiText.ClearUndo(); RenderApi(); });
            ClearStoredSession();
            try { if (File.Exists(ExitVerifierFile)) File.Delete(ExitVerifierFile); } catch { }
            Ui(() =>
            {
                _identity.Text = "Agent: cần đăng nhập lại";
                _relay.Text = "Relay: phiên Agent hết hạn";
                _listen.Enabled = false;
                _testOffice.Enabled = false;
                _wmsStatus.Text = "Web Confirm: chờ đăng nhập Agent";
                _supraInfo.Text = "HY1 · Web Confirm tạm dừng đến khi đăng nhập Agent";
                _agentFleetRenderSignature = "";
            });
            SetAgentAuthUi(false);
            SetProbeButtonsEnabled(false);
            AgentDiagnostics.Write("AGENT SESSION expired reason=" + AgentDiagnostics.Sanitize(reason));
        }

        private void RefreshDirect()
        {
            var current = SnapshotSession();
            var form = "grant_type=refresh_token&refresh_token=" + Uri.EscapeDataString(current.RefreshToken);
            var url = "https://securetoken.googleapis.com/v1/token?key=" + Uri.EscapeDataString(AgentConfig.FirebaseApiKey);
            Log("Firebase refresh START host=securetoken.googleapis.com network_class=LOCAL");
            var root = Map(_json.DeserializeObject(RequestJson("POST", url, form, "application/x-www-form-urlencoded")));
            var idToken = Convert.ToString(root["id_token"]);
            var refreshToken = Convert.ToString(root["refresh_token"]);
            var firebaseUid = FirebaseUidFromIdToken(idToken);
            var audience = FirebaseAudienceFromIdToken(idToken);
            var role = FirebaseClaimFromIdToken(idToken, "app_role");
            var baseRole = FirebaseClaimFromIdToken(idToken, "app_base_role");
            var appUserId = FirebaseClaimFromIdToken(idToken, "app_user_id");

            if (!string.Equals(audience, AgentConfig.FirebaseProjectId, StringComparison.Ordinal))
                throw new InvalidOperationException("Firebase token sai project audience.");
            if (!IsAgentOperatorRole(role, baseRole) || string.IsNullOrWhiteSpace(appUserId))
                throw new InvalidOperationException("Phiên Agent không còn quyền Quản trị Invent/Quản trị Pick Pack hợp lệ.");

            var next = new AgentSession
            {
                IdToken = idToken,
                RefreshToken = refreshToken,
                UserId = firebaseUid,
                AppUserId = appUserId,
                LoginName = current.LoginName,
                Role = role,
                BaseRole = baseRole,
                ExpiresUtc = DateTime.UtcNow.AddSeconds(ParseInt(root, "expires_in", 3600) - 60)
            };
            if (string.IsNullOrWhiteSpace(next.IdToken) ||
                string.IsNullOrWhiteSpace(next.RefreshToken) ||
                string.IsNullOrWhiteSpace(next.UserId))
                throw new InvalidOperationException("Google không trả phiên Firebase hợp lệ.");

            lock (_sessionLock) _session = next;
            SaveStoredSession(next);
            Log(
                "Firebase refresh PASS admin=" + next.AppUserId +
                " role=" + next.Role +
                " base_role=" + next.BaseRole +
                " uid=" + Fingerprint(next.UserId) +
                " aud=" + audience
            );
        }

        private AgentSession SnapshotSession()
        {
            lock (_sessionLock)
            {
                if (_session == null) throw new InvalidOperationException("Chưa đăng nhập Agent.");
                return new AgentSession
                {
                    IdToken = _session.IdToken,
                    RefreshToken = _session.RefreshToken,
                    UserId = _session.UserId,
                    AppUserId = _session.AppUserId,
                    LoginName = _session.LoginName,
                    Role = _session.Role,
                    BaseRole = _session.BaseRole,
                    ExpiresUtc = _session.ExpiresUtc
                };
            }
        }

        private static string CleanAgentUsername(string value)
        {
            value = (value ?? "").Trim();
            var colon = value.LastIndexOf(':');
            if (colon >= 0 && colon < value.Length - 1) value = value.Substring(colon + 1);
            return string.IsNullOrWhiteSpace(value) ? "--" : value;
        }

        private static string DisplayAgentUsername(AgentSession session)
        {
            if (session == null) return "--";
            var value = string.IsNullOrWhiteSpace(session.LoginName)
                ? (session.AppUserId ?? "")
                : session.LoginName;
            return CleanAgentUsername(value);
        }

        private string CurrentSessionUser()
        {
            lock (_sessionLock)
            {
                if (_session == null) return "chưa đăng nhập";
                return DisplayAgentUsername(_session);
            }
        }

        private static string JobsUrl(AgentSession s)
        {
            return AgentConfig.DatabaseUrl.TrimEnd('/') + "/relay_poc/jobs.json?auth=" + Uri.EscapeDataString(s.IdToken);
        }

        private static string JobUrl(AgentSession s, string id)
        {
            return AgentConfig.DatabaseUrl.TrimEnd('/') + "/relay_poc/jobs/" + Uri.EscapeDataString(id) + ".json?auth=" + Uri.EscapeDataString(s.IdToken);
        }

        private static string RequestJson(
            string method,
            string url,
            string body,
            string contentType,
            bool expectedHttp400 = false)
        {
            var started = Stopwatch.StartNew();
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = method;
            req.Accept = "application/json";
            req.UserAgent = "SUPRA-Inventory-Relay-Test/1.1";
            req.Timeout = 10000;
            req.ReadWriteTimeout = 10000;
            if (!string.IsNullOrWhiteSpace(contentType)) req.ContentType = contentType;

            try
            {
                if (body != null)
                {
                    if (string.IsNullOrWhiteSpace(req.ContentType)) req.ContentType = "application/json; charset=utf-8";
                    var bytes = Encoding.UTF8.GetBytes(body);
                    req.ContentLength = bytes.Length;
                    using (var output = req.GetRequestStream())
                        output.Write(bytes, 0, bytes.Length);
                }

                using (var response = (HttpWebResponse)req.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream()))
                {
                    var result = reader.ReadToEnd();
                    started.Stop();
                    AgentDiagnostics.Write("HTTP PASS method=" + method + " url=" + AgentDiagnostics.SafeUrl(url) +
                        " status=" + (int)response.StatusCode + " ms=" + started.ElapsedMilliseconds +
                        " response_bytes=" + Encoding.UTF8.GetByteCount(result));
                    return result;
                }
            }
            catch (WebException ex)
            {
                started.Stop();
                var converted = ToRelayHttpException(
                    ex,
                    method + " " + AgentDiagnostics.SafeUrl(url),
                    expectedHttp400);
                AgentDiagnostics.Write("HTTP FAIL method=" + method + " url=" + AgentDiagnostics.SafeUrl(url) +
                    " status=" + converted.StatusCode + " ms=" + started.ElapsedMilliseconds +
                    " detail=" + converted.Detail);
                throw converted;
            }
        }

        private static RelayHttpException ToRelayHttpException(
            WebException ex,
            string operation,
            bool expectedHttp400 = false)
        {
            var response = ex.Response as HttpWebResponse;
            if (response == null)
                return new RelayHttpException(0, ex.Status.ToString(), operation);

            // Capture every property needed for diagnostics before disposing the proxy/HTTP response.
            // Office proxy failures exercise this path; reading StatusCode after using(response) caused
            // ObjectDisposedException and hid the real HTTP status returned by the proxy/RTDB endpoint.
            var statusCode = (int)response.StatusCode;
            var statusDescription = response.StatusDescription ?? "";
            var responseHost = response.ResponseUri == null ? "" : response.ResponseUri.Host;
            var contentType = response.ContentType ?? "";
            var detail = "";

            try
            {
                using (response)
                using (var stream = response.GetResponseStream())
                using (var reader = stream == null ? null : new StreamReader(stream))
                    detail = reader == null ? "" : reader.ReadToEnd();
            }
            catch { }

            if (!string.IsNullOrWhiteSpace(detail))
            {
                try
                {
                    var parsed = new JavaScriptSerializer().DeserializeObject(detail) as Dictionary<string, object>;
                    object error;
                    if (parsed != null && parsed.TryGetValue("error", out error))
                        detail = Convert.ToString(error);
                }
                catch { }
            }

            var safeDetail = AgentDiagnostics.Sanitize(detail).Trim();
            if (string.IsNullOrWhiteSpace(safeDetail))
                safeDetail = AgentDiagnostics.Sanitize(statusDescription).Trim();

            AgentDiagnostics.Write(
                (expectedHttp400 && statusCode == 400
                    ? "HTTP EXPECTED RESPONSE"
                    : "HTTP ERROR RESPONSE") +
                " status=" + statusCode +
                " host=" + responseHost +
                " content_type=" + contentType +
                " web_exception=" + ex.Status);

            return new RelayHttpException(statusCode, safeDetail, operation);
        }

        private string LoadAgentRoleHint(string identifier)
        {
            try
            {
                if (!File.Exists(AgentRoleHintFile)) return "";
                var root = _json.DeserializeObject(File.ReadAllText(AgentRoleHintFile, Encoding.UTF8)) as Dictionary<string, object>;
                if (root == null) return "";
                object value;
                var key = Fingerprint((identifier ?? "").Trim().ToLowerInvariant());
                var role = root.TryGetValue(key, out value) ? Convert.ToString(value) ?? "" : "";
                return string.Equals(role, "ADMIN", StringComparison.Ordinal) ||
                       string.Equals(role, "PICKPACK_ADMIN", StringComparison.Ordinal)
                    ? role
                    : "";
            }
            catch { return ""; }
        }

        private void SaveAgentRoleHint(string identifier, string role)
        {
            if (!string.Equals(role, "ADMIN", StringComparison.Ordinal) &&
                !string.Equals(role, "PICKPACK_ADMIN", StringComparison.Ordinal))
                return;
            try
            {
                Directory.CreateDirectory(RelayDataDir);
                Dictionary<string, object> root = null;
                if (File.Exists(AgentRoleHintFile))
                {
                    try
                    {
                        root = _json.DeserializeObject(File.ReadAllText(AgentRoleHintFile, Encoding.UTF8)) as Dictionary<string, object>;
                    }
                    catch { }
                }
                if (root == null) root = new Dictionary<string, object>(StringComparer.Ordinal);
                var key = Fingerprint((identifier ?? "").Trim().ToLowerInvariant());
                root[key] = role;
                var temp = AgentRoleHintFile + ".tmp";
                File.WriteAllText(temp, _json.Serialize(root), Encoding.UTF8);
                if (File.Exists(AgentRoleHintFile)) File.Delete(AgentRoleHintFile);
                File.Move(temp, AgentRoleHintFile);
            }
            catch { }
        }

        private void SaveStoredSession(AgentSession session)
        {
            var dir = Path.GetDirectoryName(SessionFile);
            if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
            var payload = _json.Serialize(new Dictionary<string, object>
            {
                { "refresh_token", session.RefreshToken },
                { "firebase_uid", session.UserId },
                { "app_user_id", session.AppUserId ?? "" },
                { "login_name", session.LoginName ?? "" },
                { "role", session.Role ?? "" },
                { "base_role", session.BaseRole ?? "" }
            });
            File.WriteAllBytes(SessionFile, ProtectedData.Protect(Encoding.UTF8.GetBytes(payload), null, DataProtectionScope.CurrentUser));
            AgentDiagnostics.Write(
                "SESSION saved_dpapi admin=" + (session.AppUserId ?? "") +
                " role=" + (session.Role ?? "") +
                " base_role=" + (session.BaseRole ?? "") +
                " uid=" + Fingerprint(session.UserId) +
                " instance=" + Short(_agentInstanceId)
            );
        }

        private AgentSession LoadStoredSession()
        {
            if (!File.Exists(SessionFile)) return null;
            var raw = ProtectedData.Unprotect(File.ReadAllBytes(SessionFile), null, DataProtectionScope.CurrentUser);
            var map = Map(_json.DeserializeObject(Encoding.UTF8.GetString(raw)));
            object refreshValue;
            if (!map.TryGetValue("refresh_token", out refreshValue) || string.IsNullOrWhiteSpace(Convert.ToString(refreshValue)))
                throw new InvalidOperationException("Phiên Agent đã lưu thiếu refresh token.");

            object firebaseValue, appValue, loginValue, roleValue, baseRoleValue;
            var firebaseUid = map.TryGetValue("firebase_uid", out firebaseValue) ? Convert.ToString(firebaseValue) : "";
            var appUser = map.TryGetValue("app_user_id", out appValue) ? Convert.ToString(appValue) : "";
            var loginName = map.TryGetValue("login_name", out loginValue) ? Convert.ToString(loginValue) : "";
            var role = map.TryGetValue("role", out roleValue) ? Convert.ToString(roleValue) : "";
            var baseRole = map.TryGetValue("base_role", out baseRoleValue) ? Convert.ToString(baseRoleValue) : "";

            return new AgentSession
            {
                RefreshToken = Convert.ToString(refreshValue),
                UserId = firebaseUid,
                AppUserId = appUser,
                LoginName = loginName,
                Role = role,
                BaseRole = baseRole,
                IdToken = "",
                ExpiresUtc = DateTime.MinValue
            };
        }

        private void ClearStoredSession()
        {
            try
            {
                if (File.Exists(SessionFile)) File.Delete(SessionFile);
            }
            catch { }
        }

        private Dictionary<string, object> DecodeTokenPayload(string idToken)
        {
            if (string.IsNullOrWhiteSpace(idToken)) throw new InvalidOperationException("Firebase ID token trống.");
            var parts = idToken.Split('.');
            if (parts.Length != 3) throw new InvalidOperationException("Firebase ID token sai định dạng.");
            var payload = parts[1].Replace('-', '+').Replace('_', '/');
            switch (payload.Length % 4)
            {
                case 2: payload += "=="; break;
                case 3: payload += "="; break;
            }
            try
            {
                var json = Encoding.UTF8.GetString(Convert.FromBase64String(payload));
                return Map(_json.DeserializeObject(json));
            }
            catch
            {
                throw new InvalidOperationException("Không đọc được Firebase ID token payload.");
            }
        }

        private string FirebaseUidFromIdToken(string idToken)
        {
            var payload = DecodeTokenPayload(idToken);
            object value;
            var uid = payload.TryGetValue("sub", out value) ? Convert.ToString(value) : "";
            if (string.IsNullOrWhiteSpace(uid) || uid.Length > 128)
                throw new InvalidOperationException("Firebase ID token thiếu UID hợp lệ.");
            return uid;
        }

        private string FirebaseAudienceFromIdToken(string idToken)
        {
            var payload = DecodeTokenPayload(idToken);
            object value;
            return payload.TryGetValue("aud", out value) ? Convert.ToString(value) : "";
        }

        private string FirebaseClaimFromIdToken(string idToken, string claim)
        {
            var payload = DecodeTokenPayload(idToken);
            object value;
            return payload.TryGetValue(claim, out value) ? Convert.ToString(value) : "";
        }

        private string LoadOrCreateAgentInstanceId()
        {
            try
            {
                Directory.CreateDirectory(RelayDataDir);
                if (File.Exists(AgentInstanceFile))
                {
                    var existing = File.ReadAllText(AgentInstanceFile).Trim();
                    Guid parsed;
                    if (Guid.TryParse(existing, out parsed)) return parsed.ToString("N");
                }
                var created = Guid.NewGuid().ToString("N");
                File.WriteAllText(AgentInstanceFile, created, Encoding.ASCII);
                return created;
            }
            catch
            {
                return "ephemeral-" + Guid.NewGuid().ToString("N");
            }
        }

        private void LogNetworkSnapshot(string stage)
        {
            var ssid = GetSsid();
            var internet = NetworkInterface.GetIsNetworkAvailable();
            var proxy = "DIRECT";
            try
            {
                var target = new Uri(AgentConfig.DatabaseUrl);
                var systemProxy = WebRequest.DefaultWebProxy;
                if (systemProxy != null)
                {
                    var proxyUri = systemProxy.GetProxy(target);
                    if (proxyUri != null && proxyUri != target)
                        proxy = proxyUri.Scheme + "://" + proxyUri.Host + ":" + proxyUri.Port;
                }
            }
            catch (Exception ex)
            {
                proxy = "UNKNOWN:" + ex.GetType().Name;
            }

            Log("NET stage=" + stage + " network_class=LOCAL available=" + internet + " proxy=" + proxy);
            try
            {
                foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (nic.OperationalStatus != OperationalStatus.Up) continue;
                    var props = nic.GetIPProperties();
                    var ips = new List<string>();
                    foreach (var addr in props.UnicastAddresses)
                    {
                        if (addr.Address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
                            ips.Add(addr.Address.ToString());
                    }
                    var gateways = new List<string>();
                    foreach (var gw in props.GatewayAddresses)
                    {
                        if (gw.Address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
                            gateways.Add(gw.Address.ToString());
                    }
                    var dns = new List<string>();
                    foreach (var dnsAddr in props.DnsAddresses)
                    {
                        if (dnsAddr.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
                            dns.Add(dnsAddr.ToString());
                    }
                    AgentDiagnostics.Write("NETIF stage=" + stage + " name=" + nic.Name + " type=" + nic.NetworkInterfaceType +
                        " ip=" + string.Join(",", ips) + " gateway=" + string.Join(",", gateways) + " dns=" + string.Join(",", dns));
                }
            }
            catch (Exception ex)
            {
                AgentDiagnostics.Write("NETIF snapshot_failed " + ex.GetType().Name);
            }
        }

        private static string GetSsid()
        {
            try
            {
                var info = new ProcessStartInfo
                {
                    FileName = "netsh",
                    Arguments = "wlan show interfaces",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    CreateNoWindow = true
                };
                using (var process = Process.Start(info))
                {
                    if (process == null) return "UNKNOWN";
                    // D122: never block on ReadToEnd before the timeout. netsh has been
                    // observed to stall on adapter transitions; wait first, kill if needed,
                    // and only read stdout after the process has definitely exited.
                    if (!process.WaitForExit(2500))
                    {
                        try { process.Kill(); } catch { }
                        return "UNKNOWN";
                    }
                    var text = process.StandardOutput.ReadToEnd();
                    foreach (var raw in text.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None))
                    {
                        var line = raw.Trim();
                        if (line.StartsWith("SSID", StringComparison.OrdinalIgnoreCase) &&
                            !line.StartsWith("BSSID", StringComparison.OrdinalIgnoreCase))
                        {
                            var index = line.IndexOf(':');
                            if (index >= 0)
                            {
                                var value = line.Substring(index + 1).Trim();
                                if (value.Length > 0) return value;
                            }
                        }
                    }
                }
            }
            catch { }
            return "UNKNOWN";
        }

        private static string Fingerprint(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return "none";
            using (var sha = SHA256.Create())
            {
                var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(value));
                var builder = new StringBuilder();
                for (var i = 0; i < Math.Min(6, hash.Length); i++)
                    builder.Append(hash[i].ToString("x2"));
                return builder.ToString();
            }
        }

        private static long NowMs() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }
        private static string Short(string value) { return value == null ? "" : value.Substring(0, Math.Min(8, value.Length)); }
        private static string MapString(Dictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) ? Convert.ToString(value) ?? "" : "";
        }

        private static int ParseInt(Dictionary<string, object> map, string key, int fallback)
        {
            object value;
            int parsed;
            return map.TryGetValue(key, out value) && int.TryParse(Convert.ToString(value), out parsed) ? parsed : fallback;
        }
        private static Dictionary<string, object> Map(object value)
        {
            var map = value as Dictionary<string, object>;
            if (map == null) throw new InvalidOperationException("JSON response không hợp lệ.");
            return map;
        }
        private static string SafeMessage(Exception ex)
        {
            var message = AgentDiagnostics.Sanitize(ex.Message ?? ex.GetType().Name);
            return message.Length > 240 ? message.Substring(0, 240) : message;
        }

        private void Log(string message)
        {
            AgentDiagnostics.Write(AgentDiagnostics.Sanitize(message));
        }

        private void Audit(string message)
        {
            AgentDiagnostics.WriteAudit(AgentDiagnostics.Sanitize(message));
        }

        private void Ui(Action action)
        {
            if (IsDisposed || Disposing) return;
            if (InvokeRequired)
            {
                try
                {
                    if (IsHandleCreated) BeginInvoke(action);
                }
                catch (InvalidOperationException) { }
                return;
            }
            action();
        }

        private void UiSync(Action action)
        {
            if (IsDisposed) return;
            if (InvokeRequired) Invoke(action);
            else action();
        }
    }
}
