using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace SupraInventoryRelayAgent
{
    internal sealed class SupraBrowserState
    {
        internal bool Ready;
        internal bool Hidden;
        internal string State = "NOT_OPEN";
        internal string Url = "";
        internal string Browser = "";
        internal int SearchCount;
        internal int SearchActionableCount;
        internal int SearchExactCount;
        internal int SearchDecoratedCount;
        internal int ConfirmCount;
        internal int ConfirmVisibleCount;
        internal int TableCount;
        internal int PicklistCodeCount;
        internal bool DomReady;
        internal bool DataHydrated;
        internal int FrameCount;
        internal bool PageLoaded;
        internal bool LoginMarkerDetected;
        internal string NavigationType = "";
    }

    internal sealed class BrowserResourceSnapshot
    {
        internal bool Available;
        internal string Browser = "";
        internal double CpuPercent;
        internal long WorkingSetBytes;
        internal int ProcessCount;
        internal TimeSpan RunningFor;
    }

    internal sealed class SupraBrowserSearchResult
    {
        internal string Result = "LOOKUP_ERROR";
        internal readonly List<string> Matches = new List<string>();
        internal readonly List<string> MissingFragments = new List<string>();
        internal readonly List<string> AmbiguousFragments = new List<string>();
        internal readonly List<string> UnselectableFragments = new List<string>();
        internal readonly List<string> AlreadyConfirmedFragments = new List<string>();
        internal readonly List<string> StateChangedFragments = new List<string>();
        internal readonly Dictionary<string, List<string>> Candidates =
            new Dictionary<string, List<string>>(StringComparer.Ordinal);
        internal long ElapsedMs;
        internal bool SearchClicked;
        internal bool RecoveryReloaded;
        internal bool IncidentReloadAttempted;
        internal bool IncidentReloadFailed;
        internal string DomFingerprint = "";
        internal int PicklistCodeCount;
    }

    internal sealed class SupraBrowserConfirmResult
    {
        internal string Result = "CONFIRM_ERROR";
        internal string Detail = "";
        internal long ElapsedMs;
    }

    // D126: browser UI adapter. It intentionally enables only Page/Runtime domains.
    // It never enables Network, reads cookies/storage, inspects requests, or calls Supra APIs.
    internal sealed partial class SupraConfirmBrowser : IDisposable
    {
        private sealed class BrowserCandidate
        {
            internal string Name;
            internal string Path;
            internal string ProfileKey;
        }

        private enum BrowserLaunchMode
        {
            None,
            Agent,
            Desktop
        }

        private readonly Action<string> _log;
        private readonly Action _successfulReload;
        private readonly object _gate = new object();
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private Process _process;
        private int _hostGeneration;
        private DateTime _lastHostStartUtc = DateTime.MinValue;
        private DateTime _nextCdpReconnectUtc = DateTime.MinValue;
        private string _d173E195LastVisualState = "";
        private DateTime _d173E195LastVisualAtUtc = DateTime.MinValue;
        // D169: The owned x64 WebView2 host stays a separate process, but its
        // top-level viewport may be parented into the Agent Web Confirm tab.
        private IntPtr _embeddedHostWindow = IntPtr.Zero;
        private int _embeddedViewportWidth;
        private int _embeddedViewportHeight;
        private ClientWebSocket _socket;
        private int _port;
        private int _nextCommandId;
        private bool _hidden;
        private bool _manualVisibilityOverride;
        private bool _agentInputProtected = true;
        internal bool AgentInputProtected { get { lock (_gate) return _agentInputProtected; } }
        private string _browserName = "";
        private string _targetUrl = "";
        private BrowserLaunchMode _launchMode = BrowserLaunchMode.None;
        private int _confirmRouteRetryCount;
        private bool _loginMarkerObserved;
        private string _loadedNonConfirmObservedUrl = "";
        private DateTime _loadedNonConfirmObservedAtUtc = DateTime.MinValue;
        private DateTime _confirmRetryIssuedAtUtc = DateTime.MinValue;
        private int _dashboardAccessAttemptCount;
        private bool _dashboardAccessFailed;
        private DateTime _dashboardAmbiguousSinceUtc = DateTime.MinValue;
        private DateTime _dashboardRetryAfterUtc = DateTime.MinValue;
        private bool _dashboardWmsTargetAttached;
        private DateTime _dashboardAccessIssuedAtUtc = DateTime.MinValue;
        private bool _confirmReloadRequired;
        private bool _confirmReloadIssued;
        private bool _confirmReloadVerified;
        private DateTime _confirmReloadIssuedAtUtc = DateTime.MinValue;
        private DateTime _confirmReloadStableSinceUtc = DateTime.MinValue;
        private DateTime _confirmArrivalObservedAtUtc = DateTime.MinValue;
        private string _confirmArrivalUrl = "";
        private bool _emptyDataRecoveryUsed;
        private bool _e543IncidentReloadUsed;
        private bool _readinessHydrationRecoveryUsed;
        private bool _disposed;
        private TimeSpan _resourceCpuTotal = TimeSpan.Zero;
        private DateTime _resourceSampleAtUtc = DateTime.MinValue;
        private int _resourceRootPid;

        private const string WmsHost = "wms-supra.winmart.vn";
        private const string AuthDashboardHost = "auth-supra.winmart.vn";
        private const string AuthDashboardPath = "/dashboard";
        private const string SessionPath = "/sft3/session";
        private const string WmsAppDashboardPath = "/sft3/app/dashboard";
        private const string ConfirmPath = "/sft3/app/saleorder/auto-pickpack-confirm";
        private const string DashboardArrowPath = "m12 4-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z";
        private const string LoginMarkerText = "Lưu thông tin đăng nhập";
        private const string SearchText = "Tìm kiếm";
        private const string ConfirmText = "Xác nhận lấy lại hàng";
        private const string ConfirmDialogTitle = "XÁC NHẬN LẤY LẠI HÀNG";
        private const string ConfirmDialogBody = "Bạn có chắc chắn cho phép lấy hàng lại không?";
        private const string ConfirmDialogButtonText = "Xác nhận";
        private const string ConfirmDialogCloseText = "Đóng";
        private const string PageSizeLabel = "Số dòng mỗi trang";
        private const string PageSizeTarget = "100";
        private const string NoResultsText = "Không tìm thấy kết quả phù hợp";

        internal SupraConfirmBrowser(Action<string> log, Action successfulReload = null)
        {
            _log = log ?? (_ => { });
            _successfulReload = successfulReload ?? (() => { });
        }

        internal SupraBrowserState OpenOrShowAgent()
        {
            return OpenOrShow(BrowserLaunchMode.Agent);
        }

        internal SupraBrowserState OpenOrShowDesktop()
        {
            return OpenOrShow(BrowserLaunchMode.Desktop);
        }

        internal SupraBrowserState OpenAgentBackground()
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                var newHost = false;
                if (_launchMode != BrowserLaunchMode.Agent)
                {
                    StopManagedBrowserNoLock();
                    StartNoLock(BrowserLaunchMode.Agent);
                    newHost = true;
                }
                else if (!IsConnectedNoLock() && !TryReconnectNoLock())
                {
                    // A broken CDP socket is not proof that the WebView2 Host exited.
                    // Never kill a living Host (and its authenticated WMS page).
                    if (_process != null && !_process.HasExited)
                    {
                        _log("D173_E161 HOST_RECOVERY decision=DEFER reason=CDP_DOWN_HOST_ALIVE navigation=NONE");
                        return new SupraBrowserState { Ready = false, Hidden = _hidden,
                            State = "CDP_RECONNECTING", Browser = _browserName };
                    }
                    if (_process != null && _process.HasExited &&
                        DateTime.UtcNow - _lastHostStartUtc < TimeSpan.FromSeconds(15))
                    {
                        _log("D173_E161 HOST_RECOVERY decision=DEFER reason=EXIT_BACKOFF navigation=NONE");
                        return new SupraBrowserState { Ready = false, Hidden = _hidden,
                            State = "NOT_OPEN", Browser = _browserName };
                    }
                    _log("D173_E161 HOST_RECOVERY decision=RESTART reason=HOST_EXIT_CONFIRMED");
                    StopManagedBrowserNoLock();
                    StartNoLock(BrowserLaunchMode.Agent);
                    newHost = true;
                }

                // Agent172: a live Host/CDP target must preserve the WMS page.
                // UI hide, foreground and restore are presentation-only.
                _manualVisibilityOverride = true;
                if (newHost)
                {
                    ResetDirectConfirmRecoveryNoLock();
                    NavigateConfirmNoLock();
                }
                else
                    _log("SUPRA_BROWSER existing_host=REUSED navigation=NONE reason=AGENT_REOPEN");
                // E141: one visible Agent-owned host, never another WMS session.
                // Guard verification is mandatory before user input is exposed.
                if (!SetAgentInputProtectionNoLock(true))
                {
                    SetBrowserWindowsVisibleNoLock(false);
                    _hidden = true;
                    _log("E141 WEB_SHIELD state=FAIL_CLOSED reason=HOST_COMMAND_UNAVAILABLE");
                }
                else
                {
                    ShowNoLock();
                    _log("E141 WEB_SHIELD state=PROTECTED visible=true");
                }
                _log("SUPRA_BROWSER direct_confirm=" +
                     (newHost ? "INITIAL_NAVIGATE" : "PRESERVE_EXISTING") +
                     " mode=AGENT background=false");
                return new SupraBrowserState
                {
                    Ready = false,
                    Hidden = true,
                    State = "LOADING",
                    Browser = _browserName
                };
            }
        }

        internal bool IsAgentOwnedMode()
        {
            lock (_gate) return _launchMode == BrowserLaunchMode.Agent;
        }

        internal bool IsDesktopSelected()
        {
            lock (_gate) return _launchMode == BrowserLaunchMode.Desktop;
        }

        internal bool HasActiveBrowser()
        {
            lock (_gate) return _launchMode != BrowserLaunchMode.None;
        }

        // Non-sensitive local diagnostics: distinguish a live Host from a stale
        // agent-mode flag. No browser URL, session data or CDP token is logged.
        internal string HostDiagnosticSnapshot()
        {
            lock (_gate)
            {
                var alive = _process != null && !_process.HasExited;
                var window = _embeddedHostWindow;
                var exists = window != IntPtr.Zero && IsWindow(window);
                var attached = exists && (GetWindowLong(window, -16) &
                    unchecked((int)0x40000000)) != 0 && GetParent(window) != IntPtr.Zero;
                return "host=" + (alive ? "ALIVE" : _process == null ? "NONE" : "EXITED") +
                    " host_gen=" + _hostGeneration +
                    " cdp=" + (IsConnectedNoLock() ? "CONNECTED" : "DOWN") +
                    " window=" + (exists ? "FOUND" : "MISSING") +
                    " parented=" + (attached ? "YES" : "NO") +
                    " visible=" + (exists && IsWindowVisible(window) ? "YES" : "NO") +
                    " viewport=" + _embeddedViewportWidth + "x" + _embeddedViewportHeight +
                    " visual_proof=UNVERIFIED";
            }
        }

        // Host14+ E196 extension. Status 0 also covers an older Host build,
        // preserving backward compatibility without touching WMS navigation.
        internal string E196PaintCallbackState()
        {
            lock (_gate)
            {
                if (_launchMode != BrowserLaunchMode.Agent ||
                    _embeddedHostWindow == IntPtr.Zero ||
                    !IsWindow(_embeddedHostWindow))
                    return "NO_EMBEDDED_HOST";
                IntPtr result;
                var delivered = SendMessageTimeout(_embeddedHostWindow,
                    0x8000u + 0x343u, IntPtr.Zero, IntPtr.Zero,
                    0x0002u /* SMTO_ABORTIFHUNG */, 500u, out result);
                if (delivered == IntPtr.Zero) return "HOST_QUERY_TIMEOUT";
                switch (result.ToInt32())
                {
                    case 1: return "PAINT_QUEUED";
                    case 2: return "HOST_NOT_VISIBLE";
                    case 3: return "CONTROLLER_UNAVAILABLE";
                    case 4: return "VIEW_NOT_VISIBLE";
                    case 5: return "VIEWPORT_INVALID";
                    case 6: return "NATIVE_REDRAW_REQUESTED";
                    case 7: return "PAINT_CALLBACK_EXCEPTION";
                    default: return "HOST_STATUS_NOT_IMPLEMENTED";
                }
            }
        }

        internal string ActiveModeLabel()
        {
            lock (_gate)
            {
                if (_launchMode == BrowserLaunchMode.Agent) return "Web Agent";
                if (_launchMode == BrowserLaunchMode.Desktop) return "Web Desktop";
                return "";
            }
        }

        // E196: discard ONLY the owned WebView2 WMS profile after the Host has exited.
        // Never clear a shared browser profile, Agent authentication, or runtime binaries.
        internal void ResetOwnedAgentWmsProfile()
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                if (_launchMode == BrowserLaunchMode.Desktop)
                    throw new InvalidOperationException("DESKTOP_BROWSER_ACTIVE");

                var oldHost = _launchMode == BrowserLaunchMode.Agent ? _process : null;
                if (_launchMode == BrowserLaunchMode.Agent) StopManagedBrowserNoLock();
                _launchMode = BrowserLaunchMode.None;
                _browserName = "";
                _hidden = false;
                _manualVisibilityOverride = false;
                if (oldHost != null && !oldHost.HasExited)
                    throw new IOException("AGENT_HOST_STILL_RUNNING");

                var root = Path.GetFullPath(AgentBrowserStorage.CurrentRoot)
                    .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                var profile = Path.GetFullPath(Path.Combine(root, "webview2-fixed-profile"));
                if (!string.Equals(Path.GetDirectoryName(profile), root,
                    StringComparison.OrdinalIgnoreCase))
                    throw new IOException("PROFILE_OUTSIDE_MANAGED_ROOT");
                // Reject root and ancestor junctions before any recursive removal.
                for (var ancestor = new DirectoryInfo(root); ancestor != null;
                     ancestor = ancestor.Parent)
                {
                    if (ancestor.Exists &&
                        (ancestor.Attributes & FileAttributes.ReparsePoint) != 0)
                        throw new IOException("PROFILE_ANCESTOR_REPARSE_POINT");
                }
                if (File.Exists(profile)) throw new IOException("PROFILE_PATH_NOT_DIRECTORY");

                if (Directory.Exists(profile))
                {
                    // Fail closed on junctions/symlinks, including children, to
                    // ensure recursive deletion cannot cross the managed profile.
                    var folders = new Stack<string>();
                    folders.Push(profile);
                    while (folders.Count > 0)
                    {
                        var folder = folders.Pop();
                        if ((File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0)
                            throw new IOException("PROFILE_REPARSE_POINT");
                        foreach (var entry in Directory.EnumerateFileSystemEntries(folder))
                        {
                            var attributes = File.GetAttributes(entry);
                            if ((attributes & FileAttributes.ReparsePoint) != 0)
                                throw new IOException("PROFILE_CHILD_REPARSE_POINT");
                            if ((attributes & FileAttributes.Directory) != 0)
                                folders.Push(entry);
                        }
                    }
                    // WebView2 descendants can release their profile handles
                    // shortly after the managed Host exits. Retry only this
                    // already-validated Agent-owned profile; never kill other
                    // browser processes or widen the deletion scope.
                    for (var attempt = 0; attempt < 6 && Directory.Exists(profile); attempt++)
                    {
                        try
                        {
                            Directory.Delete(profile, true);
                        }
                        catch (IOException) when (attempt < 5)
                        {
                            Thread.Sleep(400);
                        }
                        catch (UnauthorizedAccessException) when (attempt < 5)
                        {
                            Thread.Sleep(400);
                        }
                        if (Directory.Exists(profile) && attempt < 5)
                        {
                            // Partial removal must not hide a newly created link.
                            if ((File.GetAttributes(profile) & FileAttributes.ReparsePoint) != 0)
                                throw new IOException("PROFILE_REPARSE_POINT");
                        }
                    }
                }
                if (Directory.Exists(profile))
                    throw new IOException("PROFILE_CLEAR_INCOMPLETE");
                _log("D173_E196_BROWSER_PROFILE result=CLEARED scope=OWNED_WMS_ONLY");
            }
        }

        internal void StopManagedBrowser()
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                StopManagedBrowserNoLock();
                _launchMode = BrowserLaunchMode.None;
                _browserName = "";
                _hidden = false;
                _manualVisibilityOverride = false;
                _log("SUPRA_BROWSER stopped_by_operator=true");
            }
        }

        private SupraBrowserState OpenOrShow(BrowserLaunchMode mode)
        {
            lock (_gate)
            {
                ThrowIfDisposed();

                if (_launchMode != mode)
                {
                    StopManagedBrowserNoLock();
                    StartNoLock(mode);
                }
                else if (!IsConnectedNoLock() && !TryReconnectNoLock())
                {
                    StopManagedBrowserNoLock();
                    StartNoLock(mode);
                }

                ResetDirectConfirmRecoveryNoLock();
                _manualVisibilityOverride = true;
                NavigateConfirmNoLock();
                _log("SUPRA_BROWSER direct_confirm=INITIAL_NAVIGATE mode=" +
                     (mode == BrowserLaunchMode.Agent ? "AGENT" : "DESKTOP"));
                ShowNoLock();
            }
            return WaitForReady(TimeSpan.FromSeconds(12));
        }

        internal SupraBrowserState WaitForReady(TimeSpan timeout)
        {
            var deadline = DateTime.UtcNow.Add(timeout <= TimeSpan.Zero ? TimeSpan.FromMilliseconds(1) : timeout);
            SupraBrowserState last = null;
            do
            {
                try
                {
                    last = RefreshState();
                    if (last.Ready) return last;
                }
                catch (Exception ex)
                {
                    last = new SupraBrowserState { Ready = false, Hidden = _hidden, State = "BROWSER_ERROR" };
                    _log("SUPRA_BROWSER readiness fail type=" + ex.GetType().Name);
                }
                Thread.Sleep(250);
            }
            while (DateTime.UtcNow < deadline);
            return last ?? new SupraBrowserState { Ready = false, Hidden = _hidden, State = "NOT_OPEN" };
        }

        // Agent172: a periodic health check must not F5/refresh the live
        // browser or trigger an unwanted login when the window is hidden.
        internal bool PassiveConfirmHealthProbe(string reason)
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                if (!IsConnectedNoLock() && !TryReconnectNoLock())
                {
                    _log("D173_E159 WEB_HEALTH state=DISCONNECTED navigation=NONE");
                    return false;
                }
                var raw = EvaluateJsonNoLock(BuildReadinessScript());
                var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
                var url = map == null ? "" : String(map, "url");
                var ready = map != null && Bool(map, "ready");
                var loaded = map != null && Bool(map, "pageLoaded");
                var hydrated = map != null && Bool(map, "dataHydrated");
                var login = map != null && Bool(map, "loginMarker");
                var onConfirm = url.IndexOf(ConfirmPath, StringComparison.OrdinalIgnoreCase) >= 0;
                var pass = ready && loaded && hydrated && !login && onConfirm &&
                    !_confirmReloadRequired;
                _log("D173_E159 WEB_HEALTH passive=" + (pass ? "PASS" : "DEFER") +
                     " ready=" + (ready ? "1" : "0") +
                     " loaded=" + (loaded ? "1" : "0") +
                     " login=" + (login ? "1" : "0") +
                     " route_confirm=" + (onConfirm ? "1" : "0") +
                     " navigation=NONE");
                return pass;
            }
        }

        internal bool ReloadConfirmForHealthCheck(TimeSpan timeout, string reason)
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                if (!IsConnectedNoLock() && !TryReconnectNoLock()) return false;

                var raw = EvaluateJsonNoLock(BuildReadinessScript());
                var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
                var url = map == null ? "" : String(map, "url");
                var loaded = map != null && Bool(map, "pageLoaded");
                var ready = map != null && Bool(map, "ready");
                var login = map != null && Bool(map, "loginMarker");
                var onConfirm = url.IndexOf(ConfirmPath, StringComparison.OrdinalIgnoreCase) >= 0;
                if (!loaded || !ready || login || !onConfirm)
                {
                    _log("D157 SESSION_CHECK reload=SKIP ready=" + (ready ? "1" : "0") +
                         " loaded=" + (loaded ? "1" : "0") +
                         " login=" + (login ? "1" : "0") +
                         " on_confirm=" + (onConfirm ? "1" : "0"));
                    return false;
                }

                // D157 deliberately reuses the field-PASS D137 top-level browser reload.
                // This is real Page.reload/F5 semantics, never a DOM-only refresh.
                IssueConfirmReloadNowNoLock("d157_" + SafeReason(reason));
                var pass = WaitForForcedConfirmReloadNoLock(
                    timeout <= TimeSpan.Zero ? TimeSpan.FromSeconds(12) : timeout);
                _log("D157 SESSION_CHECK reload=" + (pass ? "PASS" : "FAIL") +
                     " method=Page.reload ignore_cache=false");
                return pass;
            }
        }

        private static string SafeReason(string value)
        {
            var next = (value ?? "session_check").Trim();
            if (next.Length == 0) next = "session_check";
            next = next.Replace(" ", "_").Replace("\r", "").Replace("\n", "");
            return next.Length <= 48 ? next : next.Substring(0, 48);
        }

        internal SupraBrowserState RefreshState()
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                if (!IsConnectedNoLock() && !TryReconnectNoLock())
                    return new SupraBrowserState { Ready = false, Hidden = _hidden,
                        State = _process != null && !_process.HasExited ? "CDP_RECONNECTING" : "NOT_OPEN",
                        Browser = _browserName };

                var raw = EvaluateJsonNoLock(BuildReadinessScript());
                var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
                if (map == null)
                    return new SupraBrowserState { Ready = false, Hidden = _hidden, State = "DOM_UNAVAILABLE", Browser = _browserName };

                var state = new SupraBrowserState
                {
                    Ready = Bool(map, "ready"),
                    Hidden = _hidden,
                    State = String(map, "state"),
                    Url = String(map, "url"),
                    Browser = _browserName,
                    SearchCount = Int(map, "searchCount"),
                    SearchActionableCount = Int(map, "searchActionableCount"),
                    SearchExactCount = Int(map, "searchExactCount"),
                    SearchDecoratedCount = Int(map, "searchDecoratedCount"),
                    ConfirmCount = Int(map, "confirmCount"),
                    ConfirmVisibleCount = Int(map, "confirmVisibleCount"),
                    TableCount = Int(map, "tableCount"),
                    PicklistCodeCount = Int(map, "picklistCodeCount"),
                    DomReady = Bool(map, "domReady"),
                    DataHydrated = Bool(map, "dataHydrated"),
                    FrameCount = Int(map, "frameCount"),
                    PageLoaded = Bool(map, "pageLoaded"),
                    LoginMarkerDetected = Bool(map, "loginMarker"),
                    NavigationType = String(map, "navigationType")
                };

                // D137: the first DOM-complete arrival at Confirm is not sufficient proof
                // that WMS data is hydrated. Require one normal browser reload (F5
                // semantics) and a stable READY DOM after that reload before exposing
                // operational readiness.
                var reloadBarrierActive = ApplyConfirmReloadBarrierNoLock(state);
                if (!reloadBarrierActive && state.Ready)
                {
                    ResetDirectConfirmRecoveryNoLock();
                }
                else if (!reloadBarrierActive && TryRecoverConfirmRouteNoLock(state))
                {
                    state.State = _dashboardAccessAttemptCount > 0 &&
                                  _confirmRouteRetryCount == 0
                        ? "DASHBOARD_ACCESS_CLICK"
                        : "AUTO_RETRY_CONFIRM";
                }
                else if (_launchMode == BrowserLaunchMode.Agent &&
                         _dashboardAccessFailed)
                {
                    state.State = "DASHBOARD_ACCESS_FAILED";
                }
                else if (_launchMode == BrowserLaunchMode.Agent &&
                         state.PageLoaded &&
                         !state.LoginMarkerDetected &&
                         _confirmRouteRetryCount >= 1 &&
                         _confirmRetryIssuedAtUtc != DateTime.MinValue &&
                         DateTime.UtcNow - _confirmRetryIssuedAtUtc >= TimeSpan.FromSeconds(3) &&
                         !string.IsNullOrWhiteSpace(state.Url) &&
                         state.Url.IndexOf(ConfirmPath, StringComparison.OrdinalIgnoreCase) < 0)
                {
                    state.State = "CONFIRM_RETRY_EXHAUSTED";
                }

                // E141: user-facing Agent WebView2 remains visible and independent
                // of WMS readiness. Protect the physical input, not page content.
                if (_launchMode == BrowserLaunchMode.Agent && _hidden &&
                    SetAgentInputProtectionNoLock(true))
                {
                    ShowNoLock();
                    state.Hidden = false;
                }

                // E195: local-only, bounded telemetry after login/DOM
                // transitions. DOM readiness cannot prove a visible WebView2 frame.
                if (_launchMode == BrowserLaunchMode.Agent)
                {
                    var visualState = (state.LoginMarkerDetected ? "LOGIN" :
                        state.Ready ? "READY" : state.PageLoaded ? "LOADED" : "WAITING") +
                        "|dom=" + state.DomReady + "|data=" + state.DataHydrated +
                        "|frames=" + state.FrameCount;
                    var now = DateTime.UtcNow;
                    if (_d173E195LastVisualState != visualState ||
                        now - _d173E195LastVisualAtUtc >= TimeSpan.FromMinutes(2))
                    {
                        _d173E195LastVisualState = visualState;
                        _d173E195LastVisualAtUtc = now;
                        var window = _embeddedHostWindow;
                        var exists = window != IntPtr.Zero && IsWindow(window);
                        var attached = exists && (GetWindowLong(window, -16) &
                            unchecked((int)0x40000000)) != 0 &&
                            GetParent(window) != IntPtr.Zero;
                        _log("D173_E195_WEB_VISUAL state=" +
                            (state.LoginMarkerDetected ? "LOGIN" :
                                state.Ready ? "READY" : state.PageLoaded ? "LOADED" : "WAITING") +
                            " dom_ready=" + (state.DomReady ? "1" : "0") +
                            " data_hydrated=" + (state.DataHydrated ? "1" : "0") +
                            " page_loaded=" + (state.PageLoaded ? "1" : "0") +
                            " frames=" + state.FrameCount +
                            " host_generation=" + _hostGeneration +
                            " window_found=" + (exists ? "1" : "0") +
                            " parented=" + (attached ? "1" : "0") +
                            " visible=" + (exists && IsWindowVisible(window) ? "1" : "0") +
                            " viewport=" + _embeddedViewportWidth + "x" + _embeddedViewportHeight +
                            " shield=" + (_agentInputProtected ? "ON" : "OFF") +
                            " visual_proof=UNVERIFIED url_logged=false");
                    }
                }
                return state;
            }
        }

        // E175: One-time non-activating paint request when the user opens
        // an already-attached WMS tab. Does not reload WMS or recreate Host13.
        // This is only a compositor recovery hint, not proof of visual readiness.
        internal bool InvalidateEmbeddedOnTabActivation(IntPtr expectedParent)
        {
            lock (_gate)
            {
                if (_launchMode != BrowserLaunchMode.Agent || expectedParent == IntPtr.Zero ||
                    _embeddedHostWindow == IntPtr.Zero ||
                    GetParent(_embeddedHostWindow) != expectedParent ||
                    !IsWindowVisible(_embeddedHostWindow)) return false;
                // A cross-process SetParent can leave WebView2 composition blank
                // even while CDP reports a hydrated WMS DOM. Deliver an actual
                // WM_SIZE to the owned Host13 once on tab activation/unlock.
                // No navigation, profile reset, process restart or polling.
                var width = _embeddedViewportWidth;
                var height = _embeddedViewportHeight;
                if (width < 3 || height < 3) return false;
                const uint positionFlags = 0x0004 /* SWP_NOZORDER */ |
                    0x0010 /* SWP_NOACTIVATE */ | 0x0020 /* SWP_FRAMECHANGED */;
                var resized = SetWindowPos(_embeddedHostWindow, IntPtr.Zero, 0, 0,
                    width, height - 1, positionFlags);
                var restored = SetWindowPos(_embeddedHostWindow, IntPtr.Zero, 0, 0,
                    width, height, positionFlags);
                const uint redrawFlags = 0x0001 /* RDW_INVALIDATE */ |
                    0x0080 /* RDW_ALLCHILDREN */ | 0x0100 /* RDW_UPDATENOW */;
                var invalidated = RedrawWindow(_embeddedHostWindow, IntPtr.Zero,
                    IntPtr.Zero, redrawFlags);
                IntPtr ack;
                var notified = SendMessageTimeout(_embeddedHostWindow, 0x8000u + 0x342u,
                    IntPtr.Zero, IntPtr.Zero, 0x0002u, 1500u, out ack) != IntPtr.Zero &&
                    ack == new IntPtr(1);
                var success = resized && restored && invalidated && notified;
                _log("SUPRA_BROWSER embed_visual_wake=" + (success ? "NATIVE_PASS" : "NATIVE_FAIL") +
                     " host_controller_sync=" + (notified ? "REQUESTED" : "FAILED") +
                     " paint_proof=UNVERIFIED navigation=NONE");
                return success;
            }
        }

        internal bool IsReady()
        {
            try { return RefreshState().Ready; }
            catch { return false; }
        }

        // Only the Agent-owned WebView2 host is eligible. Never parent an external
        // Edge/Chrome desktop window or change its authenticated WMS session.
        internal bool TryEmbedAgentWindow(IntPtr tabHandle, int width, int height)
        {
            lock (_gate)
            {
                if (_launchMode != BrowserLaunchMode.Agent || _process == null ||
                    _process.HasExited || tabHandle == IntPtr.Zero || width < 1 || height < 1)
                    return false;

                // E146: never embed the first HWND of the host PID: hidden
                // .NET-BroadcastEventWindow and GDI+ helper HWNDs share that PID.
                var host = FindOwnedAgentBrowserFormNoLock();
                if (host == IntPtr.Zero) return false;

                var needsAttach = GetParent(host) != tabHandle;
                if (needsAttach)
                {
                    // WS_CHILD replaces popup/caption/border: embedding only the
                    // viewport, never driving a second WMS/Confirm browser.
                    var style = GetWindowLong(host, -16 /* GWL_STYLE */);
                    var embeddedStyle = (style | unchecked((int)0x40000000)) &
                        ~unchecked((int)0x80000000) & ~0x00C00000 & ~0x00040000;
                    var extendedStyle = GetWindowLong(host, -20 /* GWL_EXSTYLE */);
                    SetWindowLong(host, -16, embeddedStyle);
                    // The embedded Form must not retain a separate taskbar tile.
                    SetWindowLong(host, -20, (extendedStyle | 0x00000080 /* WS_EX_TOOLWINDOW */) &
                        ~0x00040000 /* WS_EX_APPWINDOW */);
                    SetParent(host, tabHandle);
                    if (GetParent(host) != tabHandle)
                    {
                        SetWindowLong(host, -16, style);
                        SetWindowLong(host, -20, extendedStyle);
                        _log("SUPRA_BROWSER embedded_tab=DENIED reason=WINDOW_PARENT");
                        return false;
                    }
                    SetWindowPos(host, IntPtr.Zero, 0, 0, width, height,
                        0x0020 /* SWP_FRAMECHANGED */ | 0x0010 /* SWP_NOACTIVATE */);
                    _embeddedHostWindow = host;
                    _log("SUPRA_BROWSER embedded_tab=ATTACHED host_owned=true");
                }
                else
                {
                    _embeddedHostWindow = host;
                }
                // E174: never repeatedly ShowWindow(SW_SHOW)/MoveWindow on
                // each 1-second state refresh. SW_SHOW can activate a child
                // window and steal the foreground from other applications or
                // modal dialogs. Reposition only when the viewport changes,
                // or when the owned child genuinely needs to be revealed.
                if (needsAttach || _embeddedViewportWidth != width ||
                    _embeddedViewportHeight != height || !IsWindowVisible(host))
                {
                    if (!SetWindowPos(host, IntPtr.Zero, 0, 0, width, height,
                        0x0004 /* SWP_NOZORDER */ |
                        0x0010 /* SWP_NOACTIVATE */ |
                        0x0040 /* SWP_SHOWWINDOW */))
                        return false;
                    _embeddedViewportWidth = width;
                    _embeddedViewportHeight = height;
                }
                return true;
            }
        }

        private bool OwnedByAgentHostNoLock(IntPtr window)
        {
            if (_process == null || _process.HasExited) return false;
            GetWindowThreadProcessId(window, out var pid);
            return pid == (uint)_process.Id;
        }

        // E146: the Host12 WinForms BrowserForm sets this caption before its
        // first Shown event and keeps the prefix during input-shield updates.
        // GetWindowText is used only while it is a top-level window; after
        // SetParent its previously verified HWND is tracked explicitly.
        private const string OwnedAgentBrowserTitlePrefix = "SUPRA Confirm PickList · Agent";

        private IntPtr FindOwnedAgentBrowserFormNoLock()
        {
            if (_process == null || _process.HasExited) return IntPtr.Zero;

            if (_embeddedHostWindow != IntPtr.Zero &&
                IsWindow(_embeddedHostWindow) &&
                OwnedByAgentHostNoLock(_embeddedHostWindow) &&
                (GetWindowLong(_embeddedHostWindow, -16 /* GWL_STYLE */) &
                    unchecked((int)0x40000000) /* WS_CHILD */) != 0 &&
                GetParent(_embeddedHostWindow) != IntPtr.Zero)
                return _embeddedHostWindow;

            IntPtr found = IntPtr.Zero;
            var pid = (uint)_process.Id;
            EnumWindows((candidate, _) =>
            {
                GetWindowThreadProcessId(candidate, out var candidatePid);
                if (candidatePid != pid)
                    return true;

                // Host13 ShowInTaskbar=false can create a hidden WinForms
                // owner for the real BrowserForm. Owner status is not identity;
                // accept only our exact Host PID and fixed BrowserForm caption.
                var hasWin32Owner = GetWindow(candidate, 4 /* GW_OWNER */) != IntPtr.Zero;

                // Never make hidden .NET/GDI+ helper HWNDs visible or children.
                var title = new StringBuilder(256);
                if (GetWindowText(candidate, title, title.Capacity) < 1 ||
                    !title.ToString().StartsWith(OwnedAgentBrowserTitlePrefix,
                        StringComparison.Ordinal))
                    return true;
                found = candidate;
                if (_embeddedHostWindow == IntPtr.Zero)
                    _log("SUPRA_BROWSER owned_form=FOUND owner_present=" +
                         (hasWin32Owner ? "true" : "false") + " pid_verified=true");
                return false;
            }, IntPtr.Zero);
            return found;
        }

        // E141: authenticated operator UI controls a native input shield on the
        // exact Agent-owned host HWND. It does not touch WMS JavaScript or CDP.
        internal bool SetAgentInputProtected(bool protect)
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                return SetAgentInputProtectionNoLock(protect);
            }
        }

        private bool SetAgentInputProtectionNoLock(bool protect)
        {
            if (_launchMode != BrowserLaunchMode.Agent || _process == null || _process.HasExited)
                return false;
            // Only the verified BrowserForm may receive input-shield messages.
            // Helper HWNDs share the PID but must never receive these commands.
            IntPtr host = FindOwnedAgentBrowserFormNoLock();
            if (host == IntPtr.Zero || !OwnedByAgentHostNoLock(host)) return false;
            IntPtr ack;
            // SMTO_ABORTIFHUNG; 1.5s maximum. An unresponsive host cannot
            // report a successful lock or unlock operation.
            var ok = SendMessageTimeout(host, 0x8000u + 0x341u,
                protect ? new IntPtr(1) : IntPtr.Zero, IntPtr.Zero,
                0x0002u, 1500u, out ack);
            if (ok == IntPtr.Zero || ack != new IntPtr(1)) return false;
            _agentInputProtected = protect;
            _log("E141 WEB_SHIELD state=" + (protect ? "PROTECTED" : "UNLOCKED") +
                 " command_ack=true");
            return true;
        }

        internal void Hide()
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                if (!IsConnectedNoLock()) return;
                SetBrowserWindowsVisibleNoLock(false);
                _hidden = true;
                _manualVisibilityOverride = false;
                _log("SUPRA_BROWSER visibility=HIDDEN taskbar=true process_alive=true");
            }
        }

        internal void Show()
        {
            lock (_gate)
            {
                ThrowIfDisposed();
                if (!IsConnectedNoLock())
                {
                    if (!TryReconnectNoLock())
                    {
                        var mode = _launchMode;
                        if (mode == BrowserLaunchMode.None)
                            throw new InvalidOperationException("Chưa chọn trình duyệt Agent hoặc Desktop.");
                        if (mode == BrowserLaunchMode.Agent && _process != null && !_process.HasExited)
                        {
                            _log("D173_E161 HOST_SHOW deferred=CDP_DOWN_HOST_ALIVE navigation=NONE");
                            ShowNoLock();
                            return;
                        }
                        StopManagedBrowserNoLock();
                        StartNoLock(mode);
                    }
                }
                ShowNoLock();
                _manualVisibilityOverride = true;
            }
        }

        internal BrowserResourceSnapshot SampleResourceUsage()
        {
            lock (_gate)
            {
                var output = new BrowserResourceSnapshot { Browser = _browserName ?? "" };
                if (_disposed || _process == null) return output;

                int rootPid;
                DateTime rootStarted;
                try
                {
                    if (_process.HasExited) return output;
                    rootPid = _process.Id;
                    rootStarted = _process.StartTime;
                }
                catch { return output; }

                var ids = ProcessTreeIds(rootPid);
                if (!ids.Contains(rootPid)) ids.Add(rootPid);

                long workingSet = 0L;
                var totalCpu = TimeSpan.Zero;
                var count = 0;
                foreach (var pid in ids)
                {
                    try
                    {
                        using (var process = Process.GetProcessById(pid))
                        {
                            if (process.HasExited) continue;
                            totalCpu += process.TotalProcessorTime;
                            workingSet += Math.Max(0L, process.WorkingSet64);
                            count++;
                        }
                    }
                    catch { }
                }

                var now = DateTime.UtcNow;
                double cpu = 0d;
                if (_resourceRootPid == rootPid &&
                    _resourceSampleAtUtc != DateTime.MinValue &&
                    now > _resourceSampleAtUtc &&
                    totalCpu >= _resourceCpuTotal)
                {
                    var elapsedMs = (now - _resourceSampleAtUtc).TotalMilliseconds;
                    var cpuMs = (totalCpu - _resourceCpuTotal).TotalMilliseconds;
                    if (elapsedMs > 0d)
                        cpu = Math.Max(0d, Math.Min(100d,
                            cpuMs / elapsedMs / Math.Max(1, Environment.ProcessorCount) * 100d));
                }

                _resourceRootPid = rootPid;
                _resourceCpuTotal = totalCpu;
                _resourceSampleAtUtc = now;

                output.Available = count > 0;
                output.CpuPercent = cpu;
                output.WorkingSetBytes = workingSet;
                output.ProcessCount = count;
                output.RunningFor = DateTime.Now > rootStarted ? DateTime.Now - rootStarted : TimeSpan.Zero;
                return output;
            }
        }

        private static HashSet<int> ProcessTreeIds(int rootPid)
        {
            var parentByPid = SnapshotParentProcessIds();
            var output = new HashSet<int> { rootPid };
            var changed = true;
            while (changed)
            {
                changed = false;
                foreach (var pair in parentByPid)
                {
                    if (output.Contains(pair.Key) || !output.Contains(pair.Value)) continue;
                    output.Add(pair.Key);
                    changed = true;
                }
            }
            return output;
        }

        private static Dictionary<int, int> SnapshotParentProcessIds()
        {
            var output = new Dictionary<int, int>();
            var snapshot = CreateToolhelp32Snapshot(Th32csSnapProcess, 0);
            if (snapshot == InvalidHandleValue) return output;
            try
            {
                var entry = new ProcessEntry32();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
                if (!Process32First(snapshot, ref entry)) return output;
                do
                {
                    output[(int)entry.th32ProcessID] = (int)entry.th32ParentProcessID;
                    entry.dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry32));
                }
                while (Process32Next(snapshot, ref entry));
            }
            finally
            {
                CloseHandle(snapshot);
            }
            return output;
        }

        // E543: one event-driven F5 before an incident can be reported.
        // This wrapper only searches; the caller still owns all mutation fences.
        internal SupraBrowserSearchResult SearchManyWithIncidentRecovery(
            IEnumerable<string> fragments, Func<bool> hasRecoveryBudget)
        {
            var terms = NormalizeFragments(fragments);
            var started = Stopwatch.StartNew();
            lock (_gate)
            {
                SupraBrowserSearchResult initial = null;
                Exception initialFailure = null;
                try
                {
                    // Use one common reload budget instead of nesting the old empty-table heal.
                    initial = SearchMany(terms, true, false, false, 4000);
                }
                catch (Exception ex)
                {
                    initialFailure = ex;
                    _log("D173_E543 SEARCH_RECOVERY initial_error=" + ex.GetType().Name);
                }

                if (initial != null && initial.PicklistCodeCount > 0)
                {
                    _e543IncidentReloadUsed = false;
                    return initial;
                }
                if (initialFailure == null && (initial == null || !initial.SearchClicked))
                    return initial;

                // Never reload an uncertain final Confirm or an unverified/non-Confirm page.
                // No additional scheduled checks; only existing real PDA work can enter here.
                var attemptedThisSearch = false;
                var retryStarted = false;
                var retryFailed = false;
                if (!_e543IncidentReloadUsed && hasRecoveryBudget != null && hasRecoveryBudget() &&
                    E543CanReloadConfirmNoLock() && hasRecoveryBudget())
                {
                    _e543IncidentReloadUsed = true;
                    attemptedThisSearch = true;
                    _log("D173_E543 SEARCH_RECOVERY state=START method=Page.reload");
                    try
                    {
                        IssueConfirmReloadNowNoLock("e543_search_fault");
                        if (WaitForForcedConfirmReloadNoLock(TimeSpan.FromMilliseconds(4000)))
                        {
                            retryStarted = true;
                            var recovered = SearchMany(terms, true, false, false, 4000);
                            recovered.RecoveryReloaded = true;
                            recovered.IncidentReloadAttempted = true;
                            recovered.SearchClicked = recovered.SearchClicked || (initial != null && initial.SearchClicked);
                            recovered.ElapsedMs = started.ElapsedMilliseconds;
                            if (recovered.PicklistCodeCount > 0)
                                _e543IncidentReloadUsed = false;
                            _log("D173_E543 SEARCH_RECOVERY state=" +
                                 (recovered.PicklistCodeCount > 0 ? "DATA_RESTORED" : "EMPTY_AFTER_RELOAD"));
                            return recovered;
                        }
                    }
                    catch (Exception ex)
                    {
                        retryFailed = retryStarted;
                        _log("D173_E543 SEARCH_RECOVERY retry_error=" + ex.GetType().Name);
                    }
                    _log("D173_E543 SEARCH_RECOVERY state=FAILED");
                }

                // A genuinely empty result is not by itself a Search interaction fault.
                // Preserve E278's independent-observation threshold for empty queues.
                if (initialFailure != null || retryFailed)
                {
                    if (!_e543IncidentReloadUsed)
                    {
                        _log("D173_E543 SEARCH_RECOVERY state=DEFERRED");
                        throw new InvalidOperationException("Web Confirm Search chưa được phục hồi an toàn.", initialFailure);
                    }

                    // A known login marker belongs to the existing session-expiry alert, not this one.
                    var loginRequired = E543HasLoginMarkerNoLock();
                    return new SupraBrowserSearchResult
                    {
                        Result = "LOOKUP_ERROR",
                        SearchClicked = false, // technical fault, not a synthetic empty Search
                        RecoveryReloaded = attemptedThisSearch,
                        IncidentReloadAttempted = true,
                        IncidentReloadFailed = !loginRequired,
                        ElapsedMs = started.ElapsedMilliseconds
                    };
                }

                initial.IncidentReloadAttempted = _e543IncidentReloadUsed;
                initial.RecoveryReloaded = initial.RecoveryReloaded || attemptedThisSearch;
                initial.ElapsedMs = started.ElapsedMilliseconds;
                if (attemptedThisSearch && E543HasLoginMarkerNoLock())
                    initial.SearchClicked = false;
                if (!_e543IncidentReloadUsed)
                    _log("D173_E543 SEARCH_RECOVERY state=DEFERRED");
                return initial;
            }
        }

        private bool E543CanReloadConfirmNoLock()
        {
            if (!IsConnectedNoLock() || !_confirmReloadVerified || _confirmReloadRequired ||
                D160DiagnosticTelemetry.DirtyAfterConfirm)
                return false;
            try
            {
                var map = _json.DeserializeObject(EvaluateJsonNoLock(BuildReadinessScript())) as Dictionary<string, object>;
                Uri uri;
                return map != null && !Bool(map, "loginMarker") &&
                    Uri.TryCreate(String(map, "url"), UriKind.Absolute, out uri) &&
                    uri.Scheme == Uri.UriSchemeHttps &&
                    string.Equals(uri.Host, "wms-supra.winmart.vn", StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(uri.AbsolutePath.TrimEnd('/'), ConfirmPath, StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        private bool E543HasLoginMarkerNoLock()
        {
            try
            {
                var map = _json.DeserializeObject(EvaluateJsonNoLock(BuildReadinessScript())) as Dictionary<string, object>;
                return map != null && Bool(map, "loginMarker");
            }
            catch { return false; }
        }

        internal SupraBrowserSearchResult SearchMany(IEnumerable<string> fragments, bool allowOneSearchClick, bool recoverUnselectable = true, bool recoverEmptyTable = true, int emptyRecoveryMs = 10000)
        {
            var started = Stopwatch.StartNew();
            var terms = NormalizeFragments(fragments);
            var output = new SupraBrowserSearchResult();
            if (terms.Count == 0)
            {
                output.Result = "LOOKUP_ERROR";
                return output;
            }

            lock (_gate)
            {
                ThrowIfDisposed();
                EnsureReadyNoLock();
                EnsurePageSize100NoLock();
                var scan = ScanNoLock(terms);
                var diagnosticInitialFingerprint = D160DiagnosticTelemetry.SafeHash(scan.DomFingerprint);
                var diagnosticInitialPicklists = scan.PicklistCodeCount;
                var diagnosticInitialMissing = scan.MissingFragments.Count;
                var diagnosticInitialUnselectable = scan.UnselectableFragments.Count;
                var diagnosticEpoch = D160DiagnosticTelemetry.PageEpoch;
                var diagnosticReloadAgeMs = D160DiagnosticTelemetry.ReloadAgeMs;
                var diagnosticDirty = D160DiagnosticTelemetry.DirtyAfterConfirm;
                var emptyRecoveryThisSearch = false;
                if (NeedsSearchRetry(scan) && allowOneSearchClick)
                {
                    ClickExactButtonNoLock(SearchText);
                    output.SearchClicked = true;
                    // D135: DOM retry is local-only and must not increase Firestore usage.
                    // Positive/ambiguous results return immediately. A persistent miss may
                    // settle early only after multiple identical DOM samples; 4.5s remains
                    // the hard safety bound for unusually slow WMS rendering.
                    var deadline = DateTime.UtcNow.AddMilliseconds(4500);
                    var settleNotBefore = DateTime.UtcNow.AddMilliseconds(900);
                    var initialDomFingerprint = scan.DomFingerprint ?? "";
                    var domChangedAfterSearch = false;
                    var stableMissSamples = 0;
                    var lastMissFingerprint = "";
                    SupraBrowserSearchResult latest = scan;
                    while (DateTime.UtcNow < deadline)
                    {
                        Thread.Sleep(200);
                        EnsureReadyNoLock();
                        latest = ScanNoLock(terms);
                        if (!NeedsSearchRetry(latest)) break;

                        if (!string.Equals(latest.DomFingerprint ?? "", initialDomFingerprint, StringComparison.Ordinal))
                            domChangedAfterSearch = true;

                        var unselectableOnly =
                            latest.UnselectableFragments.Count > 0 &&
                            latest.MissingFragments.Count == 0 &&
                            latest.AmbiguousFragments.Count == 0;
                        if ((domChangedAfterSearch || unselectableOnly) &&
                            DateTime.UtcNow >= settleNotBefore)
                        {
                            var fingerprint = SearchFingerprint(latest);
                            if (string.Equals(fingerprint, lastMissFingerprint, StringComparison.Ordinal))
                                stableMissSamples++;
                            else
                            {
                                lastMissFingerprint = fingerprint;
                                stableMissSamples = 1;
                            }
                            if (stableMissSamples >= 4) break;
                        }
                    }
                    scan = latest;
                }

                // D137 hotfix: v78 proved that the Confirm shell may be READY while its
                // PickList table is still empty. If the first real search sees zero PL
                // codes in the entire table, perform one bounded browser reload and retry
                // locally. This adds no Firestore/provider operation and never loops.
                if (recoverEmptyTable &&
                    allowOneSearchClick && NeedsSearchRetry(scan) &&
                    scan.PicklistCodeCount == 0 && !_emptyDataRecoveryUsed)
                {
                    _emptyDataRecoveryUsed = true;
                    emptyRecoveryThisSearch = true;
                    _log("SUPRA_BROWSER empty_data_self_heal=START first_search_zero_picklist_codes=true");
                    IssueConfirmReloadNowNoLock("empty_table_after_search");
                    if (WaitForForcedConfirmReloadNoLock(TimeSpan.FromMilliseconds(Math.Max(1000, Math.Min(10000, emptyRecoveryMs)))))
                    {
                        EnsurePageSize100NoLock();
                        ClickExactButtonNoLock(SearchText);
                        output.SearchClicked = true;
                        var healDeadline = DateTime.UtcNow.AddMilliseconds(Math.Min(4500, emptyRecoveryMs));
                        var healed = ScanNoLock(terms);
                        while (DateTime.UtcNow < healDeadline && NeedsSearchRetry(healed))
                        {
                            Thread.Sleep(200);
                            healed = ScanNoLock(terms);
                            if (healed.PicklistCodeCount > 0) break;
                        }
                        scan = healed;
                        _log("SUPRA_BROWSER empty_data_self_heal=END picklist_codes=" +
                             scan.PicklistCodeCount + " result=" + scan.Result);
                    }
                }

                // D152: a unique PickList whose checkbox is still unavailable after the
                // existing Search retry gets one bounded top-level reload. This is an
                // exception-only local browser recovery: no Firestore/provider operation,
                // no loop and no mutation. Preserve the pre-reload exact code so a row
                // that disappears/changes cannot be misclassified as a fresh NOT_FOUND.
                if (recoverUnselectable &&
                    allowOneSearchClick &&
                    !emptyRecoveryThisSearch &&
                    scan.UnselectableFragments.Count > 0 &&
                    scan.AmbiguousFragments.Count == 0)
                {
                    var beforeRecovery = new Dictionary<string, string>(StringComparer.Ordinal);
                    foreach (var term in scan.UnselectableFragments)
                    {
                        List<string> candidates;
                        if (scan.Candidates.TryGetValue(term, out candidates) &&
                            candidates != null && candidates.Count == 1)
                            beforeRecovery[term] = candidates[0];
                    }

                    if (beforeRecovery.Count > 0)
                    {
                        output.RecoveryReloaded = true;
                        _log("SUPRA_BROWSER checkbox_recovery=START terms=" + beforeRecovery.Count +
                             " reason=unique_row_checkbox_not_ready");
                        IssueConfirmReloadNowNoLock("checkbox_not_ready_after_search");
                        if (WaitForForcedConfirmReloadNoLock(TimeSpan.FromMilliseconds(4500), true))
                        {
                            EnsurePageSize100NoLock();
                            ClickExactButtonNoLock(SearchText);
                            output.SearchClicked = true;
                            var recoveryDeadline = DateTime.UtcNow.AddMilliseconds(1800);
                            var settleNotBeforeRecovery = DateTime.UtcNow.AddMilliseconds(600);
                            var recovered = ScanNoLock(terms);
                            while (DateTime.UtcNow < recoveryDeadline)
                            {
                                if (DateTime.UtcNow >= settleNotBeforeRecovery &&
                                    CheckboxRecoverySettled(beforeRecovery, recovered))
                                    break;
                                Thread.Sleep(180);
                                recovered = ScanNoLock(terms);
                            }

                            foreach (var pair in beforeRecovery)
                            {
                                List<string> after;
                                if (!recovered.Candidates.TryGetValue(pair.Key, out after) ||
                                    after == null || after.Count == 0 ||
                                    (after.Count == 1 &&
                                     !string.Equals(after[0], pair.Value, StringComparison.OrdinalIgnoreCase)))
                                {
                                    if (!recovered.StateChangedFragments.Contains(pair.Key))
                                        recovered.StateChangedFragments.Add(pair.Key);
                                }
                            }
                            scan = recovered;
                        }
                        _log("SUPRA_BROWSER checkbox_recovery=END ready=" +
                             (scan.UnselectableFragments.Count == 0 ? "1" : "0") +
                             " state_changed=" + scan.StateChangedFragments.Count +
                             " unselectable=" + scan.UnselectableFragments.Count);
                    }
                }

                CopySearch(scan, output);
                _log("D160_DIAG WMS_SEARCH terms=" + terms.Count +
                     " epoch=" + diagnosticEpoch +
                     " dirty_after_confirm=" + D160DiagnosticTelemetry.Flag(diagnosticDirty) +
                     " reload_age_ms=" + diagnosticReloadAgeMs +
                     " initial_picklists=" + diagnosticInitialPicklists +
                     " initial_missing=" + diagnosticInitialMissing +
                     " initial_unselectable=" + diagnosticInitialUnselectable +
                     " initial_dom_hash=" + diagnosticInitialFingerprint +
                     " final_picklists=" + scan.PicklistCodeCount +
                     " final_missing=" + scan.MissingFragments.Count +
                     " final_unselectable=" + scan.UnselectableFragments.Count +
                     " final_dom_hash=" + D160DiagnosticTelemetry.SafeHash(scan.DomFingerprint) +
                     " dom_changed=" + D160DiagnosticTelemetry.Flag(
                         !string.Equals(diagnosticInitialFingerprint, D160DiagnosticTelemetry.SafeHash(scan.DomFingerprint), StringComparison.Ordinal)) +
                     " search_clicked=" + D160DiagnosticTelemetry.Flag(output.SearchClicked) +
                     " recovery_reload=" + D160DiagnosticTelemetry.Flag(output.RecoveryReloaded));
            }

            started.Stop();
            output.ElapsedMs = started.ElapsedMilliseconds;
            _log("SUPRA_BROWSER search result=" + output.Result +
                 " terms=" + terms.Count +
                 " matches=" + output.Matches.Count +
                 " ambiguous=" + output.AmbiguousFragments.Count +
                 " missing=" + output.MissingFragments.Count +
                 " unselectable=" + output.UnselectableFragments.Count +
                 " state_changed=" + output.StateChangedFragments.Count +
                 " recovery_reload=" + (output.RecoveryReloaded ? "1" : "0") +
                 " ui_search_click=" + (output.SearchClicked ? "1" : "0"));
            return output;
        }

        internal SupraBrowserConfirmResult ConfirmExact(string fullPickListCode)
        {
            var bulk = ConfirmManyExact(new[] { fullPickListCode });
            return new SupraBrowserConfirmResult
            {
                Result = bulk.Result,
                Detail = bulk.Detail,
                ElapsedMs = bulk.ElapsedMs
            };
        }

        internal SupraBrowserConfirmResult VerifyExactAfterUncertain(string fullPickListCode)
        {
            // D160: the real Supra Confirm page reloads after a successful mutation and
            // the PickList row may remain visible. Row presence/disappearance is therefore
            // not business evidence. An uncertain post-click guard must never re-send WMS
            // mutation based on DOM row state.
            var started = Stopwatch.StartNew();
            var result = new SupraBrowserConfirmResult
            {
                Result = "CONFIRM_IN_PROGRESS_OR_UNCERTAIN",
                Detail = "VERIFY_ONLY_NOT_PROVABLE_BY_ROW_STATE_D160"
            };
            started.Stop();
            result.ElapsedMs = started.ElapsedMilliseconds;
            _log("SUPRA_BROWSER verify_only result=" + result.Result +
                 " detail=" + result.Detail +
                 " mutation=false row_disappearance_evidence=false");
            return result;
        }

        private void StartNoLock(BrowserLaunchMode mode)
        {
            DisposeSocketNoLock();

            if (mode == BrowserLaunchMode.Agent)
            {
                string ownedHost;
                string fixedRuntime;
                if (!AgentBrowserBundle.TryGetReady(out ownedHost, out fixedRuntime))
                    throw new InvalidOperationException("Trình duyệt Agent chưa khả dụng. Hãy tải trình duyệt Agent trước.");

                try
                {
                    StartOwnedWebView2NoLock(ownedHost, fixedRuntime);
                    _launchMode = BrowserLaunchMode.Agent;
                    return;
                }
                catch (Exception ex)
                {
                    _log("SUPRA_BROWSER owned_webview2=FAILED type=" + ex.GetType().Name +
                         " detail=" + AgentDiagnostics.Sanitize(ex.Message) +
                         " auto_fallback=false");
                    StopManagedBrowserNoLock();
                    throw;
                }
            }

            if (mode == BrowserLaunchMode.Desktop)
            {
                StartLegacyBrowserNoLock();
                _launchMode = BrowserLaunchMode.Desktop;
                return;
            }

            throw new InvalidOperationException("Chưa chọn loại trình duyệt.");
        }

        private void StartOwnedWebView2NoLock(string hostExe, string fixedRuntime)
        {
            _port = FindFreeLoopbackPort();
            var profileDir = Path.Combine(
                AgentBrowserStorage.CurrentRoot,
                "webview2-fixed-profile");
            Directory.CreateDirectory(profileDir);

            var args =
                "--url=\"" + AgentConfig.WmsPicklistConfirmUiReferenceUrl.Replace("\"", "") + "\" " +
                "--profile=\"" + profileDir.Replace("\"", "") + "\" " +
                "--runtime=\"" + fixedRuntime.Replace("\"", "") + "\" " +
                "--debug-port=" + _port + " --protected-default";

            _process = Process.Start(new ProcessStartInfo
            {
                FileName = hostExe,
                Arguments = args,
                UseShellExecute = false,
                WorkingDirectory = Path.GetDirectoryName(hostExe) ?? ""
            });
            if (_process == null) throw new InvalidOperationException("Không mở được Agent WebView2.");
            _hostGeneration++;
            _lastHostStartUtc = DateTime.UtcNow;
            _nextCdpReconnectUtc = DateTime.MinValue;
            _log("D173_E161 HOST_START host_gen=" + _hostGeneration +
                " pid=" + _process.Id + " reason=PROCESS_CREATED");

            _browserName = "Agent WebView2 Fixed";
            AttachDevToolsNoLock(TimeSpan.FromSeconds(25));
            _hidden = false;
            _agentInputProtected = true;
            _log("SUPRA_BROWSER start browser=AGENT_WEBVIEW2_FIXED loopback=127.0.0.1 profile=dedicated auto_fallback=false session_extract=false network_domain=false");
        }

        private void StartLegacyBrowserNoLock()
        {
            var browser = FindSupportedBrowser();
            if (browser == null)
                throw new InvalidOperationException("Không tìm thấy Agent WebView2, Microsoft Edge hoặc Google Chrome.");

            _port = FindFreeLoopbackPort();
            var profileDir = Path.Combine(
                AgentBrowserStorage.CurrentRoot,
                browser.ProfileKey);
            Directory.CreateDirectory(profileDir);

            var args =
                "--remote-debugging-address=127.0.0.1 " +
                "--remote-debugging-port=" + _port + " " +
                "--user-data-dir=\"" + profileDir.Replace("\"", "") + "\" " +
                "--no-first-run --no-default-browser-check " +
                "--new-window \"" + AgentConfig.WmsPicklistConfirmUiReferenceUrl + "\"";

            _process = Process.Start(new ProcessStartInfo
            {
                FileName = browser.Path,
                Arguments = args,
                UseShellExecute = true
            });
            if (_process == null)
                throw new InvalidOperationException("Không mở được " + browser.Name + ".");

            _browserName = browser.Name;
            AttachDevToolsNoLock(TimeSpan.FromSeconds(20));
            _hidden = false;
            _log("SUPRA_BROWSER start browser=" + _browserName +
                 " loopback=127.0.0.1 profile=dedicated launch=DESKTOP session_extract=false network_domain=false");
        }

        private void AttachDevToolsNoLock(TimeSpan timeout)
        {
            _targetUrl = WaitForPageTarget(_port, timeout);
            _socket = new ClientWebSocket();
            _socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(10);
            _socket.ConnectAsync(new Uri(_targetUrl), CancellationToken.None).GetAwaiter().GetResult();
            CommandNoLock("Runtime.enable", null, TimeSpan.FromSeconds(5));
            CommandNoLock("Page.enable", null, TimeSpan.FromSeconds(5));
        }

        private void NavigateConfirmNoLock()
        {
            ResetConfirmReloadGateNoLock();
            CommandNoLock("Page.navigate", new Dictionary<string, object>
            {
                { "url", AgentConfig.WmsPicklistConfirmUiReferenceUrl }
            }, TimeSpan.FromSeconds(5));
            _log("SUPRA_BROWSER confirm_reload=WAIT_FINAL_CONFIRM settle_ms=3000 reason=canonical_confirm_navigation");
        }

        private void ResetConfirmReloadGateNoLock()
        {
            _confirmReloadRequired = false;
            _confirmReloadIssued = false;
            _confirmReloadVerified = false;
            _confirmReloadIssuedAtUtc = DateTime.MinValue;
            _confirmReloadStableSinceUtc = DateTime.MinValue;
            _confirmArrivalObservedAtUtc = DateTime.MinValue;
            _confirmArrivalUrl = "";
            _emptyDataRecoveryUsed = false;
            _e543IncidentReloadUsed = false;
            _readinessHydrationRecoveryUsed = false;
        }

        private void ResetConfirmArrivalObservationNoLock()
        {
            if (_confirmReloadIssued) return;
            _confirmReloadRequired = false;
            _confirmArrivalObservedAtUtc = DateTime.MinValue;
            _confirmArrivalUrl = "";
            _confirmReloadStableSinceUtc = DateTime.MinValue;
        }

        private void IssueConfirmReloadNowNoLock(string reason)
        {
            var diagnosticPriorReloadAgeMs = D160DiagnosticTelemetry.ReloadAgeMs;
            var diagnosticEpoch = D160DiagnosticTelemetry.BeginReload(reason);
            _confirmReloadRequired = true;
            _confirmReloadIssued = true;
            _confirmReloadVerified = false;
            _confirmReloadIssuedAtUtc = DateTime.UtcNow;
            _confirmReloadStableSinceUtc = DateTime.MinValue;
            CommandNoLock("Page.reload", new Dictionary<string, object>
            {
                { "ignoreCache", false }
            }, TimeSpan.FromSeconds(5));
            _log("SUPRA_BROWSER confirm_reload=ISSUED method=Page.reload ignore_cache=false reason=" + reason);
            _log("D160_DIAG WMS_REFRESH event=ISSUED epoch=" + diagnosticEpoch +
                 " reason=" + D160DiagnosticTelemetry.SafeReason(reason) +
                 " prior_reload_age_ms=" + diagnosticPriorReloadAgeMs +
                 " dirty_after_confirm=" + D160DiagnosticTelemetry.Flag(D160DiagnosticTelemetry.DirtyAfterConfirm));
        }

        private bool ApplyConfirmReloadBarrierNoLock(SupraBrowserState state)
        {
            if (state == null || state.LoginMarkerDetected || string.IsNullOrWhiteSpace(state.Url) ||
                state.Url.IndexOf(ConfirmPath, StringComparison.OrdinalIgnoreCase) < 0)
            {
                ResetConfirmArrivalObservationNoLock();
                return false;
            }

            if (_confirmReloadVerified) return false;

            if (!state.PageLoaded)
            {
                state.Ready = false;
                state.State = _confirmReloadIssued ? "CONFIRM_REFRESHING" : "CONFIRM_SETTLING";
                return true;
            }

            var now = DateTime.UtcNow;
            if (_confirmArrivalObservedAtUtc == DateTime.MinValue ||
                !string.Equals(_confirmArrivalUrl, state.Url, StringComparison.Ordinal))
            {
                _confirmArrivalObservedAtUtc = now;
                _confirmArrivalUrl = state.Url;
                _confirmReloadRequired = true;
                _confirmReloadIssued = false;
                _confirmReloadIssuedAtUtc = DateTime.MinValue;
                _confirmReloadStableSinceUtc = DateTime.MinValue;
                state.Ready = false;
                state.State = "CONFIRM_SETTLING";
                _log("SUPRA_BROWSER confirm_reload=ARMED reason=stable_final_confirm settle_ms=3000 normal_f5=true");
                return true;
            }

            if (!_confirmReloadIssued)
            {
                // D137 hotfix: v78 reloaded only ~0.6s after the final WMS child appeared.
                // That can reload the visual shell before the authenticated WMS data
                // bootstrap settles. Hold the same final Confirm document for 3s first.
                if (now - _confirmArrivalObservedAtUtc < TimeSpan.FromSeconds(3))
                {
                    state.Ready = false;
                    state.State = "CONFIRM_SETTLING";
                    return true;
                }

                // D160 field repair: navigationType=reload may describe a reload
                // that happened before this Agent process attached to an already-open
                // browser. Never treat that stale NavigationTiming value as current
                // session proof. Issue one real Page.reload after the settle barrier.
                IssueConfirmReloadNowNoLock("final_confirm_settled_current_agent");
                state.Ready = false;
                state.State = "CONFIRM_REFRESHING";
                return true;
            }

            var realReload = string.Equals(state.NavigationType, "reload", StringComparison.OrdinalIgnoreCase);
            if (realReload && state.DomReady && !state.DataHydrated)
            {
                _confirmReloadStableSinceUtc = DateTime.MinValue;
                state.Ready = false;
                if (!_readinessHydrationRecoveryUsed &&
                    _confirmReloadIssuedAtUtc != DateTime.MinValue &&
                    now - _confirmReloadIssuedAtUtc >= TimeSpan.FromMilliseconds(1200))
                {
                    _readinessHydrationRecoveryUsed = true;
                    IssueConfirmReloadNowNoLock("confirm_data_not_hydrated");
                    state.State = "CONFIRM_DATA_REFRESHING";
                    _log("SUPRA_BROWSER confirm_data_hydration=RECOVERY_F5 picklist_codes=0 bounded_once=true");
                    return true;
                }
                state.State = "CONFIRM_DATA_EMPTY";
                return true;
            }

            if (!realReload || !state.Ready)
            {
                _confirmReloadStableSinceUtc = DateTime.MinValue;
                state.Ready = false;
                state.State = realReload ? "CONFIRM_RELOAD_VERIFY" : "CONFIRM_REFRESHING";
                return true;
            }

            if (_confirmReloadStableSinceUtc == DateTime.MinValue)
            {
                _confirmReloadStableSinceUtc = now;
                state.Ready = false;
                state.State = "CONFIRM_RELOAD_VERIFY";
                return true;
            }

            if (now - _confirmReloadStableSinceUtc < TimeSpan.FromMilliseconds(1200))
            {
                state.Ready = false;
                state.State = "CONFIRM_RELOAD_VERIFY";
                return true;
            }

            _confirmReloadRequired = false;
            _confirmReloadIssued = false;
            _confirmReloadVerified = true;
            D160DiagnosticTelemetry.MarkReloadPass();
            _confirmReloadIssuedAtUtc = DateTime.MinValue;
            _confirmReloadStableSinceUtc = DateTime.MinValue;
            _log("SUPRA_BROWSER confirm_reload=PASS navigation_type=reload settle_before_ms=3000 stable_after_ms=1200 data_hydrated=true picklist_codes=" +
                 state.PicklistCodeCount);
            _log("D160_DIAG WMS_REFRESH event=BARRIER_PASS epoch=" + D160DiagnosticTelemetry.PageEpoch +
                 " reason=" + D160DiagnosticTelemetry.LastReloadReason +
                 " picklist_codes=" + state.PicklistCodeCount +
                 " frame_count=" + state.FrameCount +
                 " dirty_after_confirm=0");
            LogD160DiagnosticPageStateNoLock("BARRIER_PASS");
            return false;
        }

        private bool WaitForForcedConfirmReloadNoLock(TimeSpan timeout, bool allowProgressExtension = false)
        {
            var softTimeout = timeout <= TimeSpan.Zero ? TimeSpan.FromMilliseconds(4500) : timeout;
            var diagnosticStarted = Stopwatch.StartNew();
            var diagnosticSamples = 0;
            var softDeadline = DateTime.UtcNow.Add(softTimeout);
            var hardDeadline = allowProgressExtension
                ? softDeadline.AddMilliseconds(3500)
                : softDeadline;
            var stableSince = DateTime.MinValue;
            var extensionArmed = false;
            var progressChanges = 0;
            var lastProgressSignature = "";
            while (DateTime.UtcNow < hardDeadline)
            {
                Thread.Sleep(250);
                diagnosticSamples++;
                var raw = EvaluateJsonNoLock(BuildReadinessScript());
                var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
                var loaded = map != null && Bool(map, "pageLoaded");
                var ready = map != null && Bool(map, "ready");
                var domReady = map != null && Bool(map, "domReady");
                var dataHydrated = map != null && Bool(map, "dataHydrated");
                var picklistCodeCount = map == null ? 0 : Math.Max(0, Int(map, "picklistCodeCount"));
                var nav = map == null ? "" : String(map, "navigationType");
                var url = map == null ? "" : String(map, "url");
                var onConfirm = url.IndexOf(ConfirmPath, StringComparison.OrdinalIgnoreCase) >= 0;
                var progressSignature =
                    (loaded ? "1" : "0") + "|" +
                    (domReady ? "1" : "0") + "|" +
                    (dataHydrated ? "1" : "0") + "|" +
                    picklistCodeCount + "|" +
                    nav + "|" +
                    (onConfirm ? "1" : "0");
                if (!string.Equals(progressSignature, lastProgressSignature, StringComparison.Ordinal))
                {
                    lastProgressSignature = progressSignature;
                    progressChanges++;
                }

                if (!extensionArmed && allowProgressExtension && DateTime.UtcNow >= softDeadline)
                {
                    var progressEligible =
                        onConfirm &&
                        loaded &&
                        string.Equals(nav, "reload", StringComparison.OrdinalIgnoreCase);
                    if (progressEligible)
                    {
                        extensionArmed = true;
                        _log("D160_DIAG WMS_REFRESH event=EXTENDED epoch=" + D160DiagnosticTelemetry.PageEpoch +
                             " reason=" + D160DiagnosticTelemetry.LastReloadReason +
                             " soft_ms=" + Math.Max(0L, (long)softTimeout.TotalMilliseconds) +
                             " hard_extra_ms=3500" +
                             " progress_changes=" + progressChanges +
                             " dom_ready=" + D160DiagnosticTelemetry.Flag(domReady) +
                             " hydrated=" + D160DiagnosticTelemetry.Flag(dataHydrated) +
                             " picklist_codes=" + picklistCodeCount);
                    }
                    else
                    {
                        break;
                    }
                }

                if (loaded && ready && onConfirm &&
                    string.Equals(nav, "reload", StringComparison.OrdinalIgnoreCase))
                {
                    if (stableSince == DateTime.MinValue) stableSince = DateTime.UtcNow;
                    if (DateTime.UtcNow - stableSince >= TimeSpan.FromMilliseconds(1200))
                    {
                        _confirmReloadRequired = false;
                        _confirmReloadIssued = false;
                        _confirmReloadVerified = true;
                        _confirmReloadIssuedAtUtc = DateTime.MinValue;
                        _confirmReloadStableSinceUtc = DateTime.MinValue;
                        _confirmArrivalObservedAtUtc = DateTime.UtcNow;
                        _confirmArrivalUrl = url;
                        // D161: a reload is not operationally successful until the
                        // hydrated Confirm page also proves the required 100-row page size.
                        try
                        {
                            EnsurePageSize100NoLock();
                        }
                        catch (Exception ex)
                        {
                            _log("D161 WMS_REFRESH page_size_100=FAIL type=" + ex.GetType().Name);
                            return false;
                        }
                        D160DiagnosticTelemetry.MarkReloadPass();
                        _log("SUPRA_BROWSER confirm_reload=SELF_HEAL_PASS navigation_type=reload hydrated=true page_size_100=true stable_after_ms=1200");
                        _log("D160_DIAG WMS_REFRESH event=PASS epoch=" + D160DiagnosticTelemetry.PageEpoch +
                             " reason=" + D160DiagnosticTelemetry.LastReloadReason +
                             " elapsed_ms=" + diagnosticStarted.ElapsedMilliseconds +
                             " readiness_samples=" + diagnosticSamples +
                             " extension_armed=" + D160DiagnosticTelemetry.Flag(extensionArmed));
                        LogD160DiagnosticPageStateNoLock("RELOAD_PASS", diagnosticStarted.ElapsedMilliseconds);
                        try { _successfulReload(); } catch { }
                        return true;
                    }
                }
                else
                {
                    stableSince = DateTime.MinValue;
                }

                if (!allowProgressExtension && DateTime.UtcNow >= softDeadline)
                    break;
                if (allowProgressExtension && !extensionArmed && DateTime.UtcNow >= softDeadline)
                    break;
            }
            _log("SUPRA_BROWSER confirm_reload=SELF_HEAL_TIMEOUT fail_closed=true");
            _log("D160_DIAG WMS_REFRESH event=TIMEOUT epoch=" + D160DiagnosticTelemetry.PageEpoch +
                 " reason=" + D160DiagnosticTelemetry.LastReloadReason +
                 " elapsed_ms=" + diagnosticStarted.ElapsedMilliseconds +
                 " readiness_samples=" + diagnosticSamples +
                 " extension_armed=" + D160DiagnosticTelemetry.Flag(extensionArmed) +
                 " progress_changes=" + progressChanges +
                 " dirty_after_confirm=" + D160DiagnosticTelemetry.Flag(D160DiagnosticTelemetry.DirtyAfterConfirm));
            LogD160DiagnosticPageStateNoLock("RELOAD_TIMEOUT", diagnosticStarted.ElapsedMilliseconds);
            return false;
        }

        private bool TryReconnectNoLock()
        {
            if (_port <= 0 || _process == null || _process.HasExited) return false;
            var now = DateTime.UtcNow;
            if (now < _nextCdpReconnectUtc) return false;
            _nextCdpReconnectUtc = now.AddSeconds(5);
            try
            {
                DisposeSocketNoLock();
                var previousTarget = _targetUrl;
                _targetUrl = WaitForPageTarget(_port, TimeSpan.FromSeconds(4));
                _socket = new ClientWebSocket();
                _socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(10);
                _socket.ConnectAsync(new Uri(_targetUrl), CancellationToken.None).GetAwaiter().GetResult();
                CommandNoLock("Runtime.enable", null, TimeSpan.FromSeconds(5));
                CommandNoLock("Page.enable", null, TimeSpan.FromSeconds(5));
                _nextCdpReconnectUtc = DateTime.MinValue;
                _log("SUPRA_BROWSER devtools=reconnected loopback=127.0.0.1 session_extract=false network_domain=false" +
                     " target_changed=" + (!string.Equals(previousTarget, _targetUrl, StringComparison.Ordinal) ? "1" : "0") +
                     " host_gen=" + _hostGeneration);
                return true;
            }
            catch (Exception ex)
            {
                DisposeSocketNoLock();
                _log("SUPRA_BROWSER devtools=reconnect_fail type=" + ex.GetType().Name);
                return false;
            }
        }

        private void ReconnectToWmsPageTargetNoLock(TimeSpan timeout)
        {
            DisposeSocketNoLock();
            _targetUrl = WaitForPageTarget(_port, timeout, true);
            _socket = new ClientWebSocket();
            _socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(10);
            _socket.ConnectAsync(new Uri(_targetUrl), CancellationToken.None).GetAwaiter().GetResult();
            CommandNoLock("Runtime.enable", null, TimeSpan.FromSeconds(5));
            CommandNoLock("Page.enable", null, TimeSpan.FromSeconds(5));
        }

        private void StopManagedBrowserNoLock()
        {
            if (_process != null)
                _log("D173_E161 HOST_STOP host_gen=" + _hostGeneration +
                     " state=" + (_process.HasExited ? "EXITED" : "ALIVE") +
                     " reason=CONTROLLED_LIFECYCLE");
            DisposeSocketNoLock();
            if (_process == null) return;
            try
            {
                if (!_process.HasExited)
                {
                    // CloseMainWindow cannot locate a reparented WS_CHILD window.
                    // Request a normal WinForms close before bounded kill fallback.
                    if (_embeddedHostWindow != IntPtr.Zero &&
                        IsWindow(_embeddedHostWindow) &&
                        OwnedByAgentHostNoLock(_embeddedHostWindow))
                    {
                        try { PostMessage(_embeddedHostWindow, 0x0010 /* WM_CLOSE */, IntPtr.Zero, IntPtr.Zero); }
                        catch { }
                    }
                    else
                    {
                        try { _process.CloseMainWindow(); } catch { }
                    }
                    try { _process.WaitForExit(1200); } catch { }
                    if (!_process.HasExited)
                    {
                        try { _process.Kill(); } catch { }
                        try { _process.WaitForExit(1200); } catch { }
                    }
                }
            }
            catch { }
            _process = null;
            _embeddedHostWindow = IntPtr.Zero;
            _resourceRootPid = 0;
            _resourceCpuTotal = TimeSpan.Zero;
            _resourceSampleAtUtc = DateTime.MinValue;
            _port = 0;
            _targetUrl = "";
            ResetDirectConfirmRecoveryNoLock();
            ResetConfirmReloadGateNoLock();
        }

        private void EnsureReadyNoLock()
        {
            if (!IsConnectedNoLock())
                throw new InvalidOperationException("Chưa mở trình duyệt Confirm PickList.");
            if (_confirmReloadRequired || !_confirmReloadVerified)
                throw new InvalidOperationException("Web Confirm đang hoàn tất bước làm mới dữ liệu trước khi cho phép xử lý PickList.");
            var raw = EvaluateJsonNoLock(BuildReadinessScript());
            var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
            if (map == null || !Bool(map, "ready") ||
                !string.Equals(String(map, "navigationType"), "reload", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Web Confirm chưa sẵn sàng sau bước làm mới dữ liệu. Hãy chờ Agent xác nhận sẵn sàng.");
        }

        private void ResetDirectConfirmRecoveryNoLock()
        {
            _confirmRouteRetryCount = 0;
            _loginMarkerObserved = false;
            _loadedNonConfirmObservedUrl = "";
            _loadedNonConfirmObservedAtUtc = DateTime.MinValue;
            _confirmRetryIssuedAtUtc = DateTime.MinValue;
            _dashboardAccessAttemptCount = 0;
            _dashboardAccessFailed = false;
            _dashboardAmbiguousSinceUtc = DateTime.MinValue;
            _dashboardRetryAfterUtc = DateTime.MinValue;
            _dashboardWmsTargetAttached = false;
            _dashboardAccessIssuedAtUtc = DateTime.MinValue;
        }

        private void ResetRouteObservationNoLock()
        {
            _loadedNonConfirmObservedUrl = "";
            _loadedNonConfirmObservedAtUtc = DateTime.MinValue;
        }

        private static bool IsAuthDashboardUrl(string value)
        {
            Uri uri;
            if (!Uri.TryCreate(value ?? "", UriKind.Absolute, out uri)) return false;
            return string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(uri.Host, AuthDashboardHost, StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(uri.AbsolutePath.TrimEnd('/'), AuthDashboardPath, StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsWmsSessionTransitionUrl(string value)
        {
            Uri uri;
            if (!Uri.TryCreate(value ?? "", UriKind.Absolute, out uri)) return false;
            if (!string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(uri.Host, WmsHost, StringComparison.OrdinalIgnoreCase))
                return false;

            var path = uri.AbsolutePath.TrimEnd('/');
            return string.Equals(path, SessionPath, StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(path, "/sft3", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsWmsAppDashboardUrl(string value)
        {
            Uri uri;
            if (!Uri.TryCreate(value ?? "", UriKind.Absolute, out uri)) return false;
            return string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(uri.Host, WmsHost, StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(uri.AbsolutePath.TrimEnd('/'), WmsAppDashboardPath, StringComparison.OrdinalIgnoreCase);
        }

        private bool IssueDashboardAccessClickNoLock(string reason)
        {
            var now = DateTime.UtcNow;
            if (now < _dashboardRetryAfterUtc) return true; // passive DOM settle, no WMS navigation
            if (_dashboardAccessAttemptCount >= 1)
            {
                _dashboardAccessFailed = true;
                _log("SUPRA_BROWSER dashboard_access=REFUSED reason=already_attempted no_loop=true");
                return false;
            }

            _dashboardAccessAttemptCount = 1;
            _dashboardAccessFailed = false;
            _dashboardWmsTargetAttached = false;
            _dashboardAccessIssuedAtUtc = DateTime.UtcNow;
            ResetRouteObservationNoLock();

            var raw = EvaluateJsonNoLock(BuildDashboardAccessClickScript());
            var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
            var result = map == null ? "DOM_ERROR" : String(map, "result");
            var reasonCode = map == null ? "DOM_ERROR" : String(map, "reason");
            var arrows = map == null ? 0 : Int(map, "arrows");
            var targets = map == null ? 0 : Int(map, "targets");

            _log("SUPRA_BROWSER dashboard_access=" + result +
                 " reason=" + reason +
                 " selector_reason=" + (string.IsNullOrWhiteSpace(reasonCode) ? "UNKNOWN" : reasonCode) +
                 " arrows=" + arrows +
                 " targets=" + targets +
                 " method=DOM_CLICK popup_semantics=preserve");

            if (!string.Equals(result, "CLICKED", StringComparison.Ordinal))
            {
                if (string.Equals(result, "TARGET_NOT_UNIQUE", StringComparison.Ordinal) &&
                    (string.Equals(reasonCode, "HY1_SFT3_AMBIGUOUS", StringComparison.Ordinal) ||
                     string.Equals(reasonCode, "ARROW_AMBIGUOUS", StringComparison.Ordinal)))
                {
                    if (_dashboardAmbiguousSinceUtc == DateTime.MinValue)
                        _dashboardAmbiguousSinceUtc = now;
                    if (now - _dashboardAmbiguousSinceUtc < TimeSpan.FromSeconds(10))
                    {
                        // An unhydrated Dashboard can briefly expose identical cards.
                        // Retry DOM selection only; never guess a card or restart Host.
                        _dashboardAccessAttemptCount = 0;
                        _dashboardRetryAfterUtc = now.AddMilliseconds(750);
                        _log("D173_E161 DASHBOARD_SELECT state=DEFER reason=SEMANTIC_AMBIGUITY navigation=NONE");
                        return true;
                    }
                }
                _dashboardAccessFailed = true;
                _log("D173_E161 DASHBOARD_SELECT state=FAIL_CLOSED reason=" + reasonCode +
                    " navigation=NONE");
                return false;
            }
            _dashboardAmbiguousSinceUtc = DateTime.MinValue;
            _dashboardRetryAfterUtc = DateTime.MinValue;

            try
            {
                ReconnectToWmsPageTargetNoLock(TimeSpan.FromSeconds(8));
                _dashboardWmsTargetAttached = true;
                _log("SUPRA_BROWSER dashboard_popup=ATTACHED devtools_target=WMS child_context=true");
                return true;
            }
            catch (Exception ex)
            {
                _dashboardAccessFailed = true;
                _log("SUPRA_BROWSER dashboard_popup=ATTACH_FAILED type=" + ex.GetType().Name +
                     " no_direct_session_fallback=true");
                return false;
            }
        }

        private void IssueDirectConfirmRetryNoLock(string sourceUrl, string reason)
        {
            _confirmRouteRetryCount = 1;
            _confirmRetryIssuedAtUtc = DateTime.UtcNow;
            ResetRouteObservationNoLock();
            NavigateConfirmNoLock();
            _log("SUPRA_BROWSER route_recovery=DIRECT_CONFIRM_RETRY retry=1 reason=" + reason +
                 " source_host_unrestricted=true");
        }

        private bool TryRecoverConfirmRouteNoLock(SupraBrowserState state)
        {
            if (_launchMode != BrowserLaunchMode.Agent || state == null || state.Ready)
                return false;

            if (state.LoginMarkerDetected)
            {
                if (!_loginMarkerObserved)
                    _log("SUPRA_BROWSER login_marker=DETECTED awaiting_user=true route_recovery=paused");

                _loginMarkerObserved = true;
                _confirmRouteRetryCount = 0;
                _confirmRetryIssuedAtUtc = DateTime.MinValue;
                _dashboardAccessAttemptCount = 0;
                _dashboardAccessFailed = false;
                _dashboardWmsTargetAttached = false;
                _dashboardAccessIssuedAtUtc = DateTime.MinValue;
                ResetRouteObservationNoLock();
                return false;
            }

            var loginJustCleared = false;
            if (_loginMarkerObserved)
            {
                _loginMarkerObserved = false;
                _confirmRouteRetryCount = 0;
                _confirmRetryIssuedAtUtc = DateTime.MinValue;
                _dashboardAccessAttemptCount = 0;
                _dashboardAccessFailed = false;
                _dashboardWmsTargetAttached = false;
                _dashboardAccessIssuedAtUtc = DateTime.MinValue;
                ResetRouteObservationNoLock();
                loginJustCleared = true;
                _log("SUPRA_BROWSER login_marker=CLEARED route_recovery=rearmed");
            }

            if (!state.PageLoaded || string.IsNullOrWhiteSpace(state.Url))
                return false;
            if (state.Url.IndexOf(ConfirmPath, StringComparison.OrdinalIgnoreCase) >= 0)
                return false;

            var now = DateTime.UtcNow;

            // Preserve the already field-proven login path: after the visible login marker
            // clears, retry the canonical Confirm URL once. If that later settles back on
            // auth Dashboard, the dashboard-click recovery below gets one bounded attempt.
            if (loginJustCleared)
            {
                IssueDirectConfirmRetryNoLock(state.Url, "login_marker_cleared");
                return true;
            }

            if (_dashboardAccessAttemptCount > 0)
            {
                if (_dashboardAccessFailed)
                    return false;

                if (!_dashboardWmsTargetAttached)
                {
                    if (_dashboardAccessIssuedAtUtc != DateTime.MinValue &&
                        now - _dashboardAccessIssuedAtUtc < TimeSpan.FromSeconds(8))
                        return true;

                    _dashboardAccessFailed = true;
                    _log("SUPRA_BROWSER dashboard_popup=ATTACH_TIMEOUT no_loop=true");
                    return false;
                }

                if (IsWmsAppDashboardUrl(state.Url))
                {
                    if (_confirmRouteRetryCount == 0)
                    {
                        IssueDirectConfirmRetryNoLock(state.Url, "dashboard_popup_sft3_ready");
                        _log("SUPRA_BROWSER dashboard_popup=SFT3_READY confirm_next=true");
                    }
                    return true;
                }

                if (IsWmsSessionTransitionUrl(state.Url) ||
                    now - _dashboardAccessIssuedAtUtc < TimeSpan.FromSeconds(12))
                {
                    return true;
                }

                _dashboardAccessFailed = true;
                _log("SUPRA_BROWSER dashboard_popup=FLOW_TIMEOUT no_loop=true");
                return false;
            }

            // Let a fully loaded non-Confirm page settle before deciding whether it is the
            // auth Dashboard or another transient SSO destination.
            if (!string.Equals(_loadedNonConfirmObservedUrl, state.Url, StringComparison.Ordinal))
            {
                _loadedNonConfirmObservedUrl = state.Url;
                _loadedNonConfirmObservedAtUtc = now;
                return false;
            }

            if (_loadedNonConfirmObservedAtUtc == DateTime.MinValue ||
                now - _loadedNonConfirmObservedAtUtc < TimeSpan.FromMilliseconds(750))
                return false;

            if (IsAuthDashboardUrl(state.Url))
            {
                // If a direct Confirm retry was just issued after login, give that normal
                // navigation a short grace before clicking Dashboard.
                if (_confirmRouteRetryCount >= 1 &&
                    _confirmRetryIssuedAtUtc != DateTime.MinValue &&
                    now - _confirmRetryIssuedAtUtc < TimeSpan.FromSeconds(3))
                    return true;

                return IssueDashboardAccessClickNoLock(
                    _confirmRouteRetryCount >= 1
                        ? "confirm_retry_returned_auth_dashboard"
                        : "initial_confirm_returned_auth_dashboard");
            }

            if (_confirmRouteRetryCount >= 1)
            {
                return _confirmRetryIssuedAtUtc != DateTime.MinValue &&
                       now - _confirmRetryIssuedAtUtc < TimeSpan.FromSeconds(3);
            }

            IssueDirectConfirmRetryNoLock(state.Url, "stable_loaded_non_login_non_confirm");
            return true;
        }

        private SupraBrowserSearchResult ScanNoLock(List<string> terms)
        {
            var raw = EvaluateJsonNoLock(BuildScanScript(terms));
            var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
            var result = new SupraBrowserSearchResult();
            if (map == null)
            {
                result.Result = "LOOKUP_ERROR";
                return result;
            }

            result.DomFingerprint = String(map, "domFingerprint");
            result.PicklistCodeCount = Int(map, "allCodeCount");
            var rows = map.TryGetValue("candidates", out var candidateObj)
                ? candidateObj as Dictionary<string, object>
                : null;
            var selectableRows = map.TryGetValue("selectable", out var selectableObj)
                ? selectableObj as Dictionary<string, object>
                : null;
            var confirmedRows = map.TryGetValue("alreadyConfirmed", out var confirmedObj)
                ? confirmedObj as Dictionary<string, object> : null;

            foreach (var term in terms)
            {
                var candidates = new List<string>();
                if (rows != null && rows.TryGetValue(term, out var rawCandidates))
                {
                    var arr = rawCandidates as object[];
                    if (arr != null)
                    {
                        foreach (var item in arr)
                        {
                            var code = Convert.ToString(item) ?? "";
                            if (Regex.IsMatch(code, "^PL[0-9]+$") &&
                                !candidates.Exists(x => string.Equals(x, code, StringComparison.OrdinalIgnoreCase)))
                                candidates.Add(code);
                        }
                    }
                }
                result.Candidates[term] = candidates;
                if (candidates.Count == 0) result.MissingFragments.Add(term);
                else if (candidates.Count > 1) result.AmbiguousFragments.Add(term);
                else
                {
                    result.Matches.Add(candidates[0]);
                    var selectableCodes = new List<string>();
                    object rawSelectable;
                    var arr = selectableRows != null && selectableRows.TryGetValue(term, out rawSelectable)
                        ? rawSelectable as object[]
                        : null;
                    if (arr != null)
                    {
                        foreach (var item in arr)
                        {
                            var code = Convert.ToString(item) ?? "";
                            if (!string.IsNullOrWhiteSpace(code)) selectableCodes.Add(code);
                        }
                    }
                    if (!selectableCodes.Exists(x => string.Equals(x, candidates[0], StringComparison.OrdinalIgnoreCase)))
                    {
                        result.UnselectableFragments.Add(term);
                        object rawConfirmed;
                        var already = confirmedRows != null && confirmedRows.TryGetValue(term, out rawConfirmed)
                            ? rawConfirmed as object[] : null;
                        if (already != null && already.Count(item =>
                            string.Equals(Convert.ToString(item), candidates[0], StringComparison.OrdinalIgnoreCase)) == 1)
                            result.AlreadyConfirmedFragments.Add(term);
                    }
                }
            }

            if (result.AmbiguousFragments.Count > 0) result.Result = "AMBIGUOUS";
            else if (result.Matches.Count > 0) result.Result = "FOUND";
            else result.Result = "NOT_FOUND";
            return result;
        }

        private void ClickExactButtonNoLock(string text)
        {
            var raw = EvaluateJsonNoLock(BuildClickButtonScript(text));
            var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
            var count = map == null ? 0 : Int(map, "count");
            var clicked = map != null && Bool(map, "clicked");
            if (count != 1 || !clicked)
                throw new InvalidOperationException("Không xác định duy nhất nút " + text + " trên Web Confirm.");
        }

        private string EvaluateJsonNoLock(string expression)
        {
            var response = CommandNoLock("Runtime.evaluate", new Dictionary<string, object>
            {
                { "expression", expression },
                { "returnByValue", true },
                { "awaitPromise", true }
            }, TimeSpan.FromSeconds(12));

            var root = _json.DeserializeObject(response) as Dictionary<string, object>;
            var result = root != null && root.TryGetValue("result", out var resultObj)
                ? resultObj as Dictionary<string, object>
                : null;
            var nested = result != null && result.TryGetValue("result", out var nestedObj)
                ? nestedObj as Dictionary<string, object>
                : null;
            var value = nested != null && nested.TryGetValue("value", out var valueObj)
                ? Convert.ToString(valueObj)
                : null;
            if (string.IsNullOrWhiteSpace(value))
                throw new InvalidOperationException("Không đọc được kết quả DOM từ Web Confirm.");
            return value;
        }

        private string CommandNoLock(string method, Dictionary<string, object> parameters, TimeSpan timeout)
        {
            if (_socket == null || _socket.State != WebSocketState.Open)
                throw new InvalidOperationException("Kết nối trình duyệt không sẵn sàng.");

            var id = ++_nextCommandId;
            var command = new Dictionary<string, object>
            {
                { "id", id },
                { "method", method }
            };
            if (parameters != null) command["params"] = parameters;
            Send(_socket, _json.Serialize(command));

            var deadline = DateTime.UtcNow.Add(timeout);
            while (DateTime.UtcNow < deadline)
            {
                var raw = Receive(_socket, deadline - DateTime.UtcNow);
                if (raw == null) continue;
                Dictionary<string, object> message;
                try { message = _json.DeserializeObject(raw) as Dictionary<string, object>; }
                catch { continue; }
                if (message == null) continue;

                if (message.TryGetValue("method", out var eventMethodObj) &&
                    string.Equals(Convert.ToString(eventMethodObj), "Page.javascriptDialogOpening", StringComparison.Ordinal))
                {
                    // D126 never auto-accepts an unknown browser dialog.
                    try
                    {
                        var dismiss = new Dictionary<string, object>
                        {
                            { "id", ++_nextCommandId },
                            { "method", "Page.handleJavaScriptDialog" },
                            { "params", new Dictionary<string, object> { { "accept", false } } }
                        };
                        Send(_socket, _json.Serialize(dismiss));
                    }
                    catch { }
                    _log("SUPRA_BROWSER javascript_dialog=dismissed fail_closed=true");
                    continue;
                }

                if (!message.TryGetValue("id", out var messageIdObj)) continue;
                if (Convert.ToInt32(messageIdObj) != id) continue;
                if (message.ContainsKey("error"))
                    throw new InvalidOperationException("Lệnh DOM trình duyệt bị từ chối.");
                return raw;
            }
            throw new TimeoutException("Quá thời gian chờ phản hồi trình duyệt.");
        }

        private bool IsConnectedNoLock()
        {
            return _socket != null && _socket.State == WebSocketState.Open &&
                   _process != null && !_process.HasExited;
        }

        private void ShowNoLock()
        {
            SetBrowserWindowsVisibleNoLock(true);
            _hidden = false;
        }

        private void SetBrowserWindowsVisibleNoLock(bool visible)
        {
            if (_process == null || _process.HasExited) return;
            if (_launchMode == BrowserLaunchMode.Agent)
            {
                var host = FindOwnedAgentBrowserFormNoLock();
                if (host == IntPtr.Zero)
                {
                    _log("SUPRA_BROWSER window_visibility=SKIPPED reason=OWNED_FORM_NOT_FOUND");
                    return; // Fail closed: never show arbitrary HWNDs in the Host PID.
                }
                // Never foreground a Host HWND which is not yet embedded into Agent.
                // An unembedded popup may have an owner, which GetParent can return.
                // Only WS_CHILD with a parent is truly embedded in the Agent tab.
                var attached = (GetWindowLong(host, -16 /* GWL_STYLE */) &
                                    unchecked((int)0x40000000) /* WS_CHILD */) != 0 &&
                               GetParent(host) != IntPtr.Zero;
                // E174: explicit presentation changes must not activate WebView2.
                ShowWindow(host, visible && attached ? SW_SHOWNOACTIVATE : SW_HIDE);
                if (visible && !attached)
                    _log("SUPRA_BROWSER window_visibility=AWAIT_EMBED");
                return;
            }
            // Desktop browser handling is intentionally unchanged.
            var pid = _process.Id;
            EnumWindows((hWnd, _) =>
            {
                GetWindowThreadProcessId(hWnd, out var windowPid);
                if (windowPid != (uint)pid) return true;
                if (!IsWindowVisible(hWnd) && visible)
                    ShowWindow(hWnd, SW_SHOW);
                else if (visible)
                {
                    ShowWindow(hWnd, SW_RESTORE);
                    SetForegroundWindow(hWnd);
                }
                else
                    ShowWindow(hWnd, SW_HIDE);
                return true;
            }, IntPtr.Zero);
        }

        private static bool NeedsSearchRetry(SupraBrowserSearchResult result)
        {
            return result != null &&
                   (result.MissingFragments.Count > 0 || result.UnselectableFragments.Any(term => !result.AlreadyConfirmedFragments.Contains(term))) &&
                   result.AmbiguousFragments.Count == 0;
        }

        private static bool CheckboxRecoverySettled(
            Dictionary<string, string> beforeRecovery,
            SupraBrowserSearchResult result)
        {
            if (result == null) return false;
            foreach (var pair in beforeRecovery)
            {
                List<string> candidates;
                if (!result.Candidates.TryGetValue(pair.Key, out candidates) ||
                    candidates == null || candidates.Count == 0)
                    continue;
                if (candidates.Count != 1)
                    continue;
                if (!string.Equals(candidates[0], pair.Value, StringComparison.OrdinalIgnoreCase))
                    continue;
                if (result.UnselectableFragments.Exists(
                    x => string.Equals(x, pair.Key, StringComparison.Ordinal)))
                    return false;
            }
            return true;
        }

        private bool ExactRowMissingAfterOneSearchNoLock(
            string code,
            TimeSpan timeout,
            string reason)
        {
            ClickExactButtonNoLock(SearchText);
            _log("SUPRA_BROWSER verify_search=START reason=" + reason +
                 " mutation=false confirm_click=false");
            var deadline = DateTime.UtcNow.Add(timeout);
            var rowMissingSamples = 0;
            var rowMissingSinceUtc = DateTime.MinValue;
            while (DateTime.UtcNow < deadline)
            {
                Thread.Sleep(200);
                var raw = EvaluateJsonNoLock(BuildPostConfirmScript(code));
                var post = _json.DeserializeObject(raw) as Dictionary<string, object>;
                if (post == null) continue;
                if (Bool(post, "rowMissing"))
                {
                    if (rowMissingSamples == 0) rowMissingSinceUtc = DateTime.UtcNow;
                    rowMissingSamples++;
                    if (rowMissingSamples >= 3 &&
                        DateTime.UtcNow - rowMissingSinceUtc >= TimeSpan.FromMilliseconds(600))
                    {
                        _log("SUPRA_BROWSER verify_search=ROW_REMOVED_STABLE reason=" + reason);
                        return true;
                    }
                }
                else
                {
                    rowMissingSamples = 0;
                    rowMissingSinceUtc = DateTime.MinValue;
                }
            }
            _log("SUPRA_BROWSER verify_search=ROW_PRESENT_OR_UNSTABLE reason=" + reason);
            return false;
        }

        private static string SearchFingerprint(SupraBrowserSearchResult result)
        {
            if (result == null) return "NULL";
            var parts = new List<string>
            {
                result.Result ?? "",
                "M:" + string.Join(",", result.MissingFragments.ToArray()),
                "A:" + string.Join(",", result.AmbiguousFragments.ToArray()),
                "U:" + string.Join(",", result.UnselectableFragments.ToArray()),
                "C:" + string.Join(",", result.AlreadyConfirmedFragments.ToArray()),
                "D:" + (result.DomFingerprint ?? "")
            };
            foreach (var pair in result.Candidates.OrderBy(x => x.Key, StringComparer.Ordinal))
            {
                var values = pair.Value == null ? new string[0] : pair.Value.OrderBy(x => x, StringComparer.Ordinal).ToArray();
                parts.Add(pair.Key + "=" + string.Join(",", values));
            }
            return string.Join("|", parts.ToArray());
        }

        private static void CopySearch(SupraBrowserSearchResult source, SupraBrowserSearchResult target)
        {
            target.Result = source.Result;
            target.PicklistCodeCount = source.PicklistCodeCount;
            target.Matches.AddRange(source.Matches);
            target.MissingFragments.AddRange(source.MissingFragments);
            target.AmbiguousFragments.AddRange(source.AmbiguousFragments);
            target.UnselectableFragments.AddRange(source.UnselectableFragments);
            target.AlreadyConfirmedFragments.AddRange(source.AlreadyConfirmedFragments);
            target.StateChangedFragments.AddRange(source.StateChangedFragments);
            target.RecoveryReloaded = target.RecoveryReloaded || source.RecoveryReloaded;
            foreach (var pair in source.Candidates)
                target.Candidates[pair.Key] = new List<string>(pair.Value);
        }

        private static List<string> NormalizeFragments(IEnumerable<string> values)
        {
            var output = new List<string>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var raw in values ?? new string[0])
            {
                var value = (raw ?? "").Trim();
                if (!Regex.IsMatch(value, "^[0-9]{3,20}$")) continue;
                if (seen.Add(value)) output.Add(value);
            }
            return output;
        }

        private static string MapDomFailure(string value)
        {
            switch (value ?? "")
            {
                case "ROW_NOT_FOUND": return "EXACT_CODE_NOT_RESOLVED";
                case "ROW_AMBIGUOUS": return "AMBIGUOUS_PICKLIST";
                case "CHECKBOX_NOT_UNIQUE":
                case "CHECKBOX_DISABLED":
                case "CHECKBOX_VERIFY_FAILED":
                case "CONFIRM_BUTTON_NOT_UNIQUE":
                case "CONFIRM_BUTTON_DISABLED":
                case "CONFIRM_DIALOG_NOT_FOUND":
                case "CONFIRM_DIALOG_AMBIGUOUS":
                case "CONFIRM_DIALOG_TITLE_MISMATCH":
                case "CONFIRM_DIALOG_BODY_MISMATCH":
                case "CONFIRM_DIALOG_BUTTON_NOT_UNIQUE":
                case "CONFIRM_DIALOG_BUTTON_DISABLED":
                case "CONFIRM_DIALOG_CLOSE_NOT_UNIQUE":
                case "PAGE_NOT_READY":
                    return "CONFIRM_REJECTED";
                default:
                    return "CONFIRM_IN_PROGRESS_OR_UNCERTAIN";
            }
        }

        private void EnsurePageSize100NoLock()
        {
            var diagnosticStarted = Stopwatch.StartNew();
            var raw = EvaluateJsonNoLock(BuildEnsurePageSize100Script());
            var map = _json.DeserializeObject(raw) as Dictionary<string, object>;
            var result = map == null ? "DOM_ERROR" : String(map, "result");
            _log("D160_DIAG PAGE_SIZE result=" + SafeDiagnosticValue(result) +
                 " epoch=" + D160DiagnosticTelemetry.PageEpoch +
                 " before=" + SafeDiagnosticValue(map == null ? "" : String(map, "before")) +
                 " after=" + SafeDiagnosticValue(map == null ? "" : String(map, "after")) +
                 " elapsed_ms=" + diagnosticStarted.ElapsedMilliseconds);
            if (string.Equals(result, "ALREADY_100", StringComparison.Ordinal) ||
                string.Equals(result, "CHANGED_100", StringComparison.Ordinal))
                return;
            throw new InvalidOperationException("Không đặt được Số dòng mỗi trang = 100 · " + result);
        }

        private static string BuildEnsurePageSize100Script()
        {
            return @"(async () => {
              const norm = v => String(v || '').replace(/\s+/g,' ').trim();
              const fold = v => norm(v).toLowerCase();
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seenDocs = new Set();
              const addDoc = d => {
                if (!d || seenDocs.has(d) || docs.length >= 8) return;
                seenDocs.add(d); docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);

              const labelText = '" + PageSizeLabel + @"';
              const targetText = '" + PageSizeTarget + @"';
              const controlSelector = 'select,[role=combobox],mat-select,.mat-select-trigger,.mat-mdc-select-trigger';
              const allowed = /^(5|7|10|25|50|100)$/;
              const leaves = docs.flatMap(d => [...d.querySelectorAll('body *')]).filter(e =>
                visible(e) && fold(e.innerText || e.textContent) === fold(labelText) &&
                ![...e.children].some(child => visible(child) && fold(child.innerText || child.textContent) === fold(labelText)));

              if (!leaves.length) return JSON.stringify({result:'PAGE_SIZE_LABEL_NOT_FOUND'});

              const candidates = [];
              const seenControls = new Set();
              for (const label of leaves) {
                let host = label.parentElement;
                for (let depth = 1; host && depth <= 8; depth++, host = host.parentElement) {
                  const controls = [...host.querySelectorAll(controlSelector)].filter(visible);
                  for (const control of controls) {
                    if (seenControls.has(control)) continue;
                    const value = norm(control.value || control.innerText || control.textContent);
                    const aria = norm(control.getAttribute && (control.getAttribute('aria-label') || control.getAttribute('title')));
                    const semantic = allowed.test(value) ||
                      fold(aria).includes(fold(labelText)) ||
                      fold(host.innerText || host.textContent).includes(fold(labelText));
                    if (!semantic) continue;
                    seenControls.add(control);
                    candidates.push({control,depth,value});
                  }
                  if (candidates.some(x => x.depth === depth)) break;
                }
              }

              if (!candidates.length) return JSON.stringify({result:'PAGE_SIZE_CONTROL_NOT_FOUND',labels:leaves.length});

              candidates.sort((a,b) => a.depth - b.depth);
              const setNative = control => {
                const options = [...control.options].filter(o =>
                  norm(o.value) === targetText || norm(o.textContent) === targetText);
                if (options.length !== 1) return false;
                control.value = options[0].value;
                control.dispatchEvent(new Event('input',{bubbles:true}));
                control.dispatchEvent(new Event('change',{bubbles:true}));
                return true;
              };

              const current = control => norm(control.value || control.innerText || control.textContent);
              for (const candidate of candidates) {
                const control = candidate.control;
                const before = current(control);
                if (/(^|\s)100(\s|$)/.test(before))
                  return JSON.stringify({result:'ALREADY_100',candidates:candidates.length,before:before,after:before});

                let changed = false;
                if (control.tagName && control.tagName.toLowerCase() === 'select') {
                  changed = setNative(control);
                } else {
                  try { control.click(); } catch (_) { continue; }
                  let option = null;
                  const deadline = Date.now() + 2500;
                  do {
                    const options = docs.flatMap(d => [...d.querySelectorAll('[role=option],mat-option,.mat-option,.mat-mdc-option')])
                      .filter(e => visible(e) && norm(e.innerText || e.textContent) === targetText);
                    if (options.length) { option = options[0]; break; }
                    await new Promise(r => setTimeout(r,80));
                  } while (Date.now() < deadline);
                  if (option) {
                    option.click();
                    changed = true;
                  }
                }

                if (!changed) continue;
                const verifyDeadline = Date.now() + 4500;
                do {
                  await new Promise(r => setTimeout(r,100));
                  if (/(^|\s)100(\s|$)/.test(current(control))) {
                    await new Promise(r => setTimeout(r,300));
                    return JSON.stringify({result:'CHANGED_100',candidates:candidates.length,before:before,after:current(control)});
                  }
                } while (Date.now() < verifyDeadline);
              }

              return JSON.stringify({
                result:'PAGE_SIZE_100_VERIFY_FAILED',
                labels:leaves.length,
                candidates:candidates.length,
                values:candidates.map(x => current(x.control)).slice(0,6)
              });
            })()";
        }

        private string BuildDashboardAccessClickScript()
        {
            var arrowJson = _json.Serialize(DashboardArrowPath);
            return @"(() => {
              const arrowPath = " + arrowJson + @";
              const fold = value => (value || '')
                .normalize('NFC')
                .replace(/[\u200B-\u200D\uFEFF]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .toLowerCase();
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seen = new Set();
              const addDoc = d => {
                if (!d || seen.has(d) || docs.length >= 8) return;
                seen.add(d);
                docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe,frame')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);

              const candidates = [];
              let arrows = 0;
              for (const d of docs) {
                for (const path of [...d.querySelectorAll('path')]) {
                  if (path.getAttribute('d') !== arrowPath) continue;
                  const svg = path.closest('svg');
                  if (!svg || !visible(svg)) continue;
                  arrows++;
                  const button = path.closest('button,[role=button],a');
                  if (!button || !visible(button) || button.disabled ||
                      button.getAttribute('aria-disabled') === 'true') continue;

                  let best = null;
                  let node = button;
                  for (let depth = 0; node && depth < 10; depth++, node = node.parentElement) {
                    if (!visible(node)) continue;
                    const text = fold(node.innerText || node.textContent);
                    if (!text.includes('sft3')) continue;
                    if (!(text.includes('kho hưng yên 1') || text.includes('hy1'))) continue;
                    // The same top-level Dashboard ancestor contains all card labels.
                    // It must not make every arrow look like HY1 SFT3. Only a
                    // card with exactly one matching arrow can own this button.
                    const ownedArrows = [...node.querySelectorAll('path')]
                      .filter(p => p.getAttribute('d') === arrowPath &&
                        p.closest('button,[role=button],a')).length;
                    if (ownedArrows !== 1) continue;
                    best = { scoped: true };
                    break;
                  }

                  candidates.push({ button, matched: !!best });
                }
              }

              const matched = candidates.filter(x => x.matched);
              let chosen = null;
              let reason = 'NOT_FOUND';

              if (matched.length === 1) {
                chosen = matched[0];
                reason = 'HY1_SFT3_UNIQUE';
              } else if (matched.length > 1) {
                // Never choose by screen geometry: DPI/responsive cards can tie.
                reason = 'HY1_SFT3_AMBIGUOUS';
              } else if (candidates.length === 1) {
                chosen = candidates[0];
                reason = 'UNIQUE_ARROW_FALLBACK';
              } else if (candidates.length > 1) {
                reason = 'ARROW_AMBIGUOUS';
              }

              if (!chosen) {
                return JSON.stringify({
                  result: 'TARGET_NOT_UNIQUE',
                  reason,
                  arrows,
                  targets: matched.length,
                  docs: docs.length
                });
              }

              chosen.button.focus({ preventScroll: true });
              chosen.button.click();

              return JSON.stringify({
                result: 'CLICKED',
                reason,
                arrows,
                targets: matched.length,
                docs: docs.length
              });
            })()";
        }

        private static string BuildReadinessScript()
        {
            return @"(() => {
              const norm = v => {
                const raw = String(v || '');
                const unicode = raw.normalize ? raw.normalize('NFC') : raw;
                return unicode.replace(/[\u200B-\u200D\uFEFF]/g,' ').replace(/\s+/g,' ').trim();
              };
              const fold = v => norm(v).toLowerCase();
              const txt = e => norm((e && (e.innerText || e.value || e.textContent)) || '');
              const names = e => !e ? [] : [
                e.innerText, e.value, e.textContent,
                e.getAttribute && e.getAttribute('aria-label'),
                e.getAttribute && e.getAttribute('title')
              ].map(norm).filter(Boolean);
              const decorationOnly = value => {
                let extra = fold(value);
                extra = extra.replace(/\b(search|magnify|magnifying|glass|find|icon)\b/g,' ');
                extra = extra.replace(/[^a-z0-9à-ỹ]+/g,'');
                return extra.length === 0;
              };
              const labelKind = (e, target) => {
                const wanted = fold(target);
                let decorated = false;
                for (const value of names(e)) {
                  const current = fold(value);
                  if (current === wanted) return 2;
                  const at = current.indexOf(wanted);
                  if (at < 0 || current.indexOf(wanted, at + wanted.length) >= 0) continue;
                  const extra = current.slice(0, at) + ' ' + current.slice(at + wanted.length);
                  if (decorationOnly(extra)) decorated = true;
                }
                return decorated ? 1 : 0;
              };
              const named = (e, target) => labelKind(e, target) > 0;
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seen = new Set();
              const addDoc = d => {
                if (!d || seen.has(d) || docs.length >= 8) return;
                seen.add(d); docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);
              const semanticSelector = 'button,input[type=button],input[type=submit],a,[role=button]';
              const semantic = d => [...d.querySelectorAll(semanticSelector)];
              const controls = docs.flatMap(semantic);
              const searchSemantic = controls.filter(e => visible(e) && named(e, 'Tìm kiếm'));
              const searchLeaf = docs.flatMap(d => [...d.querySelectorAll('body *')]).filter(e =>
                visible(e) && named(e, 'Tìm kiếm') &&
                ![...e.children].some(child => visible(child) && named(child, 'Tìm kiếm')));
              const searchSet = new Set(searchSemantic);
              for (const leaf of searchLeaf) searchSet.add(leaf.closest(semanticSelector) || leaf);
              const search = [...searchSet].filter(visible);
              const searchExact = search.filter(e => labelKind(e, 'Tìm kiếm') === 2);
              const searchDecorated = search.filter(e => labelKind(e, 'Tìm kiếm') === 1);
              const confirm = controls.filter(e => names(e).some(v => fold(v) === fold('Xác nhận lấy lại hàng')));
              const confirmVisible = confirm.filter(visible);
              const tableSurfaces = docs.flatMap(d => [...d.querySelectorAll('table,[role=grid],[role=table]')]).filter(visible);
              const rowSurfaces = docs.flatMap(d => [...d.querySelectorAll('tr,[role=row]')]).filter(visible);
              const picklistCodes = [...new Set(rowSurfaces.flatMap(row =>
                ((((row.innerText || row.textContent) || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []))))];
              const loginMarker = docs.flatMap(d => [...d.querySelectorAll('body *')]).some(e =>
                visible(e) && fold(txt(e)) === fold('" + LoginMarkerText + @"'));
              const pageLoaded = document.readyState === 'complete';
              const navigationEntries = (performance && performance.getEntriesByType)
                ? performance.getEntriesByType('navigation') : [];
              const navigationType = navigationEntries && navigationEntries.length
                ? String(navigationEntries[navigationEntries.length - 1].type || '') : '';
              const pathOk = location.hostname === 'wms-supra.winmart.vn' && location.pathname.indexOf('" + ConfirmPath + @"') >= 0;
              const tableOk = tableSurfaces.length > 0 || rowSurfaces.length > 0;
              const domReady = pathOk && tableOk && search.length === 1 && confirm.length === 1;
              // D161 v110: an explicit WMS no-results surface is hydrated data,
              // not an unavailable Confirm session. This lets Agent activate before
              // the first PickList of a shift; a later PDA request still runs the
              // normal Search/recovery path. A blank/unhydrated shell without this
              // explicit marker remains fail-closed.
              const explicitEmpty = docs.flatMap(d => [...d.querySelectorAll('body *')]).some(e =>
                visible(e) && fold(txt(e)) === fold('" + NoResultsText + @"'));
              const dataHydrated = domReady && (picklistCodes.length > 0 || explicitEmpty);
              const ready = domReady && dataHydrated;
              let state = 'WRONG_PAGE';
              if (loginMarker) state = 'LOGIN_REQUIRED';
              else if (pathOk && domReady && !dataHydrated) state = 'CONFIRM_DATA_EMPTY';
              else if (pathOk && !domReady) state = (search.length > 0 || confirm.length > 0 || tableOk) ? 'CONFIRM_DOM_PARTIAL' : 'LOGIN_OR_DOM_NOT_READY';
              if (ready) state = explicitEmpty && picklistCodes.length === 0 ? 'READY_EMPTY' : 'READY';
              return JSON.stringify({
                ready,
                domReady,
                dataHydrated,
                picklistCodeCount: picklistCodes.length,
                state,
                pageLoaded,
                loginMarker,
                navigationType,
                url: location.origin + location.pathname + location.hash,
                searchCount: search.length,
                searchActionableCount: search.filter(e => !e.disabled && e.getAttribute('aria-disabled') !== 'true').length,
                searchExactCount: searchExact.length,
                searchDecoratedCount: searchDecorated.length,
                confirmCount: confirm.length,
                confirmVisibleCount: confirmVisible.length,
                tableCount: tableSurfaces.length || rowSurfaces.length,
                frameCount: Math.max(0, docs.length - 1),
                explicitEmpty
              });
            })()";
        }

        private string BuildScanScript(List<string> terms)
        {
            var termsJson = _json.Serialize(terms);
            return @"(() => {
              const terms = " + termsJson + @";
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seen = new Set();
              const addDoc = d => {
                if (!d || seen.has(d) || docs.length >= 8) return;
                seen.add(d); docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);
              const rows = docs.flatMap(d => [...d.querySelectorAll('tr,[role=row]')]).filter(visible);
              const candidates = {};
              const selectable = {};
              const alreadyConfirmed = {};
              const rowOccurrences = {};
              const allCodes = [];
              for (const term of terms) { candidates[term] = []; selectable[term] = []; alreadyConfirmed[term] = []; }
              for (const row of rows) {
                const text = ((row.innerText || row.textContent) || '').toUpperCase();
                const codes = [...new Set(text.match(/\bPL[0-9]+\b/g) || [])];
                for (const code of codes) if (!allCodes.includes(code)) allCodes.push(code);
                if (!codes.length) continue;
                const native = [...row.querySelectorAll('input[type=checkbox]')].filter(visible);
                const roles = native.length ? [] : [...row.querySelectorAll('[role=checkbox]')].filter(visible);
                const boxes = native.length ? native : roles;
                const boxReady = boxes.length === 1 &&
                  !boxes[0].disabled &&
                  boxes[0].getAttribute('aria-disabled') !== 'true';
                // This is a read-only proof on the SAME unique PL row. Never click this action.
                const norm = v => String(v || '').normalize('NFC').replace(/\s+/g,' ').trim();
                const rowHasReclaimAction = !boxReady &&
                  [...row.querySelectorAll('button,a,[role=button],input[type=button],input[type=submit]')]
                    .filter(visible).some(el => norm(el.innerText || el.value || el.textContent) === 'Xác nhận lấy lại hàng');
                for (const code of codes) {
                  if (!/^PL[0-9]+$/.test(code)) continue;
                  rowOccurrences[code] = (rowOccurrences[code] || 0) + 1;
                  for (const term of terms) {
                    if (!code.endsWith(term)) continue;
                    if (!candidates[term].includes(code)) candidates[term].push(code);
                    if (boxReady && !selectable[term].includes(code)) selectable[term].push(code);
                    if (rowHasReclaimAction && !alreadyConfirmed[term].includes(code)) alreadyConfirmed[term].push(code);
                  }
                }
              }
              for (const term of terms)
                alreadyConfirmed[term] = alreadyConfirmed[term].filter(code => rowOccurrences[code] === 1);
              allCodes.sort();
              const domFingerprint = rows.length + ':' + allCodes.join(',');
              return JSON.stringify({candidates,selectable,alreadyConfirmed,domFingerprint,allCodeCount:allCodes.length});
            })()";
        }

        private static string BuildClickButtonScript(string text)
        {
            var escaped = JavaScriptString(text);
            return @"(() => {
              const target = '" + escaped + @"';
              const norm = v => {
                const raw = String(v || '');
                const unicode = raw.normalize ? raw.normalize('NFC') : raw;
                return unicode.replace(/[\u200B-\u200D\uFEFF]/g,' ').replace(/\s+/g,' ').trim();
              };
              const fold = v => norm(v).toLowerCase();
              const names = e => !e ? [] : [
                e.innerText, e.value, e.textContent,
                e.getAttribute && e.getAttribute('aria-label'),
                e.getAttribute && e.getAttribute('title')
              ].map(norm).filter(Boolean);
              const decorationOnly = value => {
                let extra = fold(value);
                extra = extra.replace(/\b(search|magnify|magnifying|glass|find|icon)\b/g,' ');
                extra = extra.replace(/[^a-z0-9à-ỹ]+/g,'');
                return extra.length === 0;
              };
              const named = (e, value) => names(e).some(candidate => {
                const wanted = fold(value);
                const current = fold(candidate);
                if (current === wanted) return true;
                const at = current.indexOf(wanted);
                if (at < 0 || current.indexOf(wanted, at + wanted.length) >= 0) return false;
                const extra = current.slice(0, at) + ' ' + current.slice(at + wanted.length);
                return decorationOnly(extra);
              });
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seen = new Set();
              const addDoc = d => {
                if (!d || seen.has(d) || docs.length >= 8) return;
                seen.add(d); docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);
              const semanticSelector = 'button,input[type=button],input[type=submit],a,[role=button]';
              const semantic = docs.flatMap(d => [...d.querySelectorAll(semanticSelector)])
                .filter(e => visible(e) && named(e, target));
              const leaf = docs.flatMap(d => [...d.querySelectorAll('body *')]).filter(e =>
                visible(e) && named(e, target) &&
                ![...e.children].some(child => visible(child) && named(child, target)));
              const targets = new Set(semantic);
              for (const e of leaf) targets.add(e.closest(semanticSelector) || e);
              const buttons = [...targets].filter(e =>
                visible(e) && !e.disabled && e.getAttribute('aria-disabled') !== 'true');
              if (buttons.length === 1) buttons[0].click();
              return JSON.stringify({count: buttons.length, clicked: buttons.length === 1});
            })()";
        }

        private static string BuildMutationScript(string code)
        {
            var escaped = JavaScriptString(code);
            return @"(async () => {
              const code = '" + escaped + @"';
              const norm = v => (v || '').replace(/\s+/g,' ').trim();
              const txt = e => norm((e && (e.innerText || e.value || e.textContent)) || '');
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seen = new Set();
              const addDoc = d => {
                if (!d || seen.has(d) || docs.length >= 8) return;
                seen.add(d); docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);
              const pathOk = location.hostname === 'wms-supra.winmart.vn' && location.pathname.indexOf('" + ConfirmPath + @"') >= 0;
              if (!pathOk) return JSON.stringify({result:'PAGE_NOT_READY'});
              const allRows = () => docs.flatMap(d => [...d.querySelectorAll('tr,[role=row]')]).filter(visible);
              const resolveRows = () => allRows().filter(row => {
                const codes = [...new Set((((row.innerText || row.textContent) || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []))];
                return codes.includes(code);
              });
              let rows = resolveRows();
              if (rows.length === 0) return JSON.stringify({result:'ROW_NOT_FOUND'});
              if (rows.length !== 1) return JSON.stringify({result:'ROW_AMBIGUOUS'});
              let row = rows[0];
              const native = [...row.querySelectorAll('input[type=checkbox]')].filter(e => visible(e) && !e.disabled);
              const roles = native.length ? [] : [...row.querySelectorAll('[role=checkbox]')].filter(e =>
                visible(e) && e.getAttribute('aria-disabled') !== 'true');
              const boxes = native.length ? native : roles;
              if (boxes.length !== 1) return JSON.stringify({result:'CHECKBOX_NOT_UNIQUE', count:boxes.length});
              const box = boxes[0];
              if (box.disabled || box.getAttribute('aria-disabled') === 'true') return JSON.stringify({result:'CHECKBOX_DISABLED'});
              const isChecked = () => native.length ? !!box.checked : box.getAttribute('aria-checked') === 'true';
              if (!isChecked()) box.click();
              const checkboxDeadline = Date.now() + 1200;
              while (!isChecked() && Date.now() < checkboxDeadline) await new Promise(r => setTimeout(r, 60));
              if (!isChecked()) return JSON.stringify({result:'CHECKBOX_VERIFY_FAILED'});

              rows = resolveRows();
              if (rows.length === 0) return JSON.stringify({result:'ROW_NOT_FOUND'});
              if (rows.length !== 1) return JSON.stringify({result:'ROW_AMBIGUOUS'});
              row = rows[0];
              const codesAgain = [...new Set((((row.innerText || row.textContent) || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []))];
              if (!codesAgain.includes(code)) return JSON.stringify({result:'ROW_CHANGED'});

              const semantic = d => [...d.querySelectorAll('button,input[type=button],input[type=submit],a,[role=button]')];
              let confirmButtons = [];
              const confirmDeadline = Date.now() + 1600;
              do {
                confirmButtons = docs.flatMap(semantic).filter(e => visible(e) && txt(e) === '" + ConfirmText + @"');
                if (confirmButtons.length === 1 && !confirmButtons[0].disabled && confirmButtons[0].getAttribute('aria-disabled') !== 'true') break;
                await new Promise(r => setTimeout(r, 80));
              } while (Date.now() < confirmDeadline);
              if (confirmButtons.length !== 1) return JSON.stringify({result:'CONFIRM_BUTTON_NOT_UNIQUE', count:confirmButtons.length});
              const confirm = confirmButtons[0];
              if (confirm.disabled || confirm.getAttribute('aria-disabled') === 'true') return JSON.stringify({result:'CONFIRM_BUTTON_DISABLED'});
              confirm.click();

              const dialogTitle = '" + ConfirmDialogTitle + @"';
              const dialogBody = '" + ConfirmDialogBody + @"';
              const dialogConfirmText = '" + ConfirmDialogButtonText + @"';
              const dialogCloseText = '" + ConfirmDialogCloseText + @"';
              const fold = v => norm(v).toLowerCase();
              const exact = (e, value) => fold(txt(e)) === fold(value);
              const semanticButtons = root => [...root.querySelectorAll('button,input[type=button],input[type=submit],a,[role=button]')].filter(visible);
              const exactVisibleDescendants = (root, value) => {
                const nodes = [root, ...root.querySelectorAll('*')];
                return nodes.filter(e =>
                  visible(e) && exact(e, value) &&
                  ![...e.children].some(child => visible(child) && exact(child, value)));
              };
              const dialogSelector = '[role=dialog],.modal-dialog,.modal-content,.mat-dialog-container,.mat-mdc-dialog-container,.ant-modal,.swal2-popup';
              const resolveDialog = () => {
                const candidates = new Set();
                for (const d of docs) {
                  for (const node of [...d.querySelectorAll(dialogSelector)].filter(visible)) candidates.add(node);
                  const titleLeaves = [...d.querySelectorAll('body *')].filter(e =>
                    visible(e) && exact(e, dialogTitle) &&
                    ![...e.children].some(child => visible(child) && exact(child, dialogTitle)));
                  for (const title of titleLeaves) {
                    let node = title.parentElement;
                    let depth = 0;
                    while (node && depth++ < 8) {
                      if (!visible(node)) { node = node.parentElement; continue; }
                      const bodyOk = exactVisibleDescendants(node, dialogBody).length === 1;
                      const actions = semanticButtons(node);
                      const confirmCount = actions.filter(e => exact(e, dialogConfirmText)).length;
                      const closeCount = actions.filter(e => exact(e, dialogCloseText)).length;
                      if (bodyOk && confirmCount === 1 && closeCount === 1) {
                        candidates.add(node);
                        break;
                      }
                      node = node.parentElement;
                    }
                  }
                }

                let matches = [...candidates].filter(root =>
                  visible(root) &&
                  exactVisibleDescendants(root, dialogTitle).length === 1 &&
                  exactVisibleDescendants(root, dialogBody).length === 1);
                matches = matches.filter(root =>
                  !matches.some(other => other !== root && root.contains(other)));
                if (matches.length === 0) return {result:'WAIT'};
                if (matches.length !== 1) return {result:'CONFIRM_DIALOG_AMBIGUOUS', count:matches.length};

                const dialog = matches[0];
                const titleCount = exactVisibleDescendants(dialog, dialogTitle).length;
                if (titleCount !== 1) return {result:'CONFIRM_DIALOG_TITLE_MISMATCH', count:titleCount};
                const bodyCount = exactVisibleDescendants(dialog, dialogBody).length;
                if (bodyCount !== 1) return {result:'CONFIRM_DIALOG_BODY_MISMATCH', count:bodyCount};

                const actions = semanticButtons(dialog);
                const dialogConfirm = actions.filter(e => exact(e, dialogConfirmText));
                const dialogClose = actions.filter(e => exact(e, dialogCloseText));
                if (dialogConfirm.length !== 1) return {result:'CONFIRM_DIALOG_BUTTON_NOT_UNIQUE', count:dialogConfirm.length};
                if (dialogClose.length !== 1) return {result:'CONFIRM_DIALOG_CLOSE_NOT_UNIQUE', count:dialogClose.length};
                if (dialogConfirm[0].disabled || dialogConfirm[0].getAttribute('aria-disabled') === 'true')
                  return {result:'CONFIRM_DIALOG_BUTTON_DISABLED'};
                return {result:'READY', button:dialogConfirm[0]};
              };

              const dialogDeadline = Date.now() + 2500;
              let dialogState = {result:'WAIT'};
              do {
                dialogState = resolveDialog();
                if (dialogState.result !== 'WAIT') break;
                await new Promise(r => setTimeout(r, 80));
              } while (Date.now() < dialogDeadline);

              if (dialogState.result === 'WAIT') return JSON.stringify({result:'CONFIRM_DIALOG_NOT_FOUND'});
              if (dialogState.result !== 'READY') return JSON.stringify({result:dialogState.result, count:dialogState.count || 0});
              dialogState.button.click();
              return JSON.stringify({result:'CLICKED', stage:'DIALOG_CONFIRMED'});
            })()";
        }

        private static string BuildPostConfirmScript(string code)
        {
            var escaped = JavaScriptString(code);
            return @"(() => {
              const code = '" + escaped + @"';
              const visible = e => !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
              const docs = [];
              const seen = new Set();
              const addDoc = d => {
                if (!d || seen.has(d) || docs.length >= 8) return;
                seen.add(d); docs.push(d);
                for (const frame of [...d.querySelectorAll('iframe')]) {
                  try { if (frame.contentDocument) addDoc(frame.contentDocument); } catch (_) {}
                }
              };
              addDoc(document);
              const rows = docs.flatMap(d => [...d.querySelectorAll('tr,[role=row]')]).filter(visible).filter(row => {
                const codes = [...new Set((((row.innerText || row.textContent) || '').toUpperCase().match(/\bPL[0-9]+\b/g) || []))];
                return codes.includes(code);
              });
              const successNodes = docs.flatMap(d => [...d.querySelectorAll('.toast-success,.alert-success,.swal2-success,[role=alert]')]).filter(visible);
              const successText = successNodes.map(e => (e.innerText || e.textContent || '')).join(' ').toLowerCase();
              const dangerNodes = docs.flatMap(d => [...d.querySelectorAll('.toast-error,.alert-danger,.alert-error,.swal2-error,[role=alert]')]).filter(visible);
              const dangerText = dangerNodes.map(e => (e.innerText || e.textContent || '')).join(' ').toLowerCase();
              const successWord = successText.includes('thành công') || successText.includes('success');
              const rejectWord = dangerText.includes('thất bại') || dangerText.includes('không thể') || dangerText.includes('error');
              if (successWord) return JSON.stringify({success:true,rejected:false,rowMissing:false,signal:'SUCCESS_SURFACE'});
              if (rejectWord) return JSON.stringify({success:false,rejected:true,rowMissing:false,signal:'ERROR_SURFACE'});
              if (rows.length === 0) return JSON.stringify({success:false,rejected:false,rowMissing:true,signal:'ROW_REMOVED'});
              return JSON.stringify({success:false,rejected:false,rowMissing:false,signal:'PENDING'});
            })()";
        }

        private static string JavaScriptString(string value)
        {
            return (value ?? "")
                .Replace("\\", "\\\\")
                .Replace("'", "\\'")
                .Replace("\r", "\\r")
                .Replace("\n", "\\n");
        }

        private static BrowserCandidate FindSupportedBrowser()
        {
            var pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var candidates = new[]
            {
                new BrowserCandidate { Name = "Microsoft Edge", ProfileKey = "edge", Path = Path.Combine(pf86, "Microsoft", "Edge", "Application", "msedge.exe") },
                new BrowserCandidate { Name = "Microsoft Edge", ProfileKey = "edge", Path = Path.Combine(pf, "Microsoft", "Edge", "Application", "msedge.exe") },
                new BrowserCandidate { Name = "Microsoft Edge", ProfileKey = "edge", Path = Path.Combine(local, "Microsoft", "Edge", "Application", "msedge.exe") },
                new BrowserCandidate { Name = "Google Chrome", ProfileKey = "chrome", Path = Path.Combine(pf, "Google", "Chrome", "Application", "chrome.exe") },
                new BrowserCandidate { Name = "Google Chrome", ProfileKey = "chrome", Path = Path.Combine(pf86, "Google", "Chrome", "Application", "chrome.exe") },
                new BrowserCandidate { Name = "Google Chrome", ProfileKey = "chrome", Path = Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe") }
            };
            foreach (var candidate in candidates)
                if (!string.IsNullOrWhiteSpace(candidate.Path) && File.Exists(candidate.Path)) return candidate;
            return null;
        }

        private static int FindFreeLoopbackPort()
        {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();
            return port;
        }

        private static string WaitForPageTarget(int port, TimeSpan timeout)
        {
            return WaitForPageTarget(port, timeout, false);
        }

        private static string WaitForPageTarget(int port, TimeSpan timeout, bool requireWms)
        {
            var deadline = DateTime.UtcNow.Add(timeout);
            Exception last = null;
            while (DateTime.UtcNow < deadline)
            {
                try
                {
                    var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/json/list");
                    req.Method = "GET";
                    req.Proxy = null;
                    req.Timeout = 1500;
                    using (var response = (HttpWebResponse)req.GetResponse())
                    using (var reader = new StreamReader(response.GetResponseStream()))
                    {
                        var raw = reader.ReadToEnd();
                        var items = new JavaScriptSerializer().DeserializeObject(raw) as object[];
                        if (items != null)
                        {
                            string fallback = null;
                            foreach (var item in items)
                            {
                                var map = item as Dictionary<string, object>;
                                if (map == null) continue;
                                if (!string.Equals(String(map, "type"), "page", StringComparison.OrdinalIgnoreCase)) continue;
                                var ws = String(map, "webSocketDebuggerUrl");
                                if (string.IsNullOrWhiteSpace(ws)) continue;
                                if (fallback == null) fallback = ws;
                                var url = String(map, "url");
                                Uri pageUri;
                                if (Uri.TryCreate(url, UriKind.Absolute, out pageUri) &&
                                    string.Equals(pageUri.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                                    string.Equals(pageUri.Host, WmsHost, StringComparison.OrdinalIgnoreCase) &&
                                    // The marked read-only side tab may start on
                                    // the exact same Confirm route; never attach
                                    // the main controller to that distinct tab.
                                    !string.Equals(pageUri.Fragment,
                                        AgentConfig.WmsSkuSideTabFragment, StringComparison.Ordinal))
                                    return ws;
                            }
                            if (!requireWms && !string.IsNullOrWhiteSpace(fallback)) return fallback;
                        }
                    }
                }
                catch (Exception ex) { last = ex; }
                Thread.Sleep(250);
            }
            throw new InvalidOperationException("Trình duyệt đã mở nhưng Agent không kết nối được DevTools loopback.", last);
        }

        private static void Send(ClientWebSocket socket, string value)
        {
            var bytes = Encoding.UTF8.GetBytes(value);
            socket.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None)
                .GetAwaiter().GetResult();
        }

        private static string Receive(ClientWebSocket socket, TimeSpan timeout)
        {
            if (timeout <= TimeSpan.Zero) return null;
            using (var cts = new CancellationTokenSource(timeout))
            using (var buffer = new MemoryStream())
            {
                try
                {
                    var chunk = new byte[16 * 1024];
                    while (true)
                    {
                        var result = socket.ReceiveAsync(new ArraySegment<byte>(chunk), cts.Token).GetAwaiter().GetResult();
                        if (result.MessageType == WebSocketMessageType.Close) return null;
                        if (result.Count > 0) buffer.Write(chunk, 0, result.Count);
                        if (result.EndOfMessage) break;
                    }
                    return Encoding.UTF8.GetString(buffer.ToArray());
                }
                catch (OperationCanceledException) { return null; }
            }
        }

        private static bool Bool(Dictionary<string, object> map, string key)
        {
            return map != null && map.TryGetValue(key, out var value) && Convert.ToBoolean(value);
        }

        private static int Int(Dictionary<string, object> map, string key)
        {
            if (map == null || !map.TryGetValue(key, out var value) || value == null) return 0;
            return Convert.ToInt32(value);
        }

        private static string String(Dictionary<string, object> map, string key)
        {
            return map != null && map.TryGetValue(key, out var value) ? Convert.ToString(value) ?? "" : "";
        }

        private void DisposeSocketNoLock()
        {
            try { if (_socket != null) _socket.Dispose(); } catch { }
            _socket = null;
        }

        public void Dispose()
        {
            lock (_gate)
            {
                if (_disposed) return;
                _disposed = true;
                StopManagedBrowserNoLock();
            }
        }

        private void ThrowIfDisposed()
        {
            if (_disposed) throw new ObjectDisposedException(nameof(SupraConfirmBrowser));
        }

        private const uint Th32csSnapProcess = 0x00000002;
        private static readonly IntPtr InvalidHandleValue = new IntPtr(-1);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        private struct ProcessEntry32
        {
            internal uint dwSize;
            internal uint cntUsage;
            internal uint th32ProcessID;
            internal IntPtr th32DefaultHeapID;
            internal uint th32ModuleID;
            internal uint cntThreads;
            internal uint th32ParentProcessID;
            internal int pcPriClassBase;
            internal uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            internal string szExeFile;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern bool Process32First(IntPtr hSnapshot, ref ProcessEntry32 lppe);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern bool Process32Next(IntPtr hSnapshot, ref ProcessEntry32 lppe);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private const int SW_HIDE = 0;
        private const int SW_SHOW = 5;
        private const int SW_SHOWNOACTIVATE = 4;
        private const int SW_RESTORE = 9;

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg,
            IntPtr wParam, IntPtr lParam, uint flags, uint timeoutMs, out IntPtr result);

        [DllImport("user32.dll")]
        private static extern IntPtr GetParent(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetParent(IntPtr hWndChild, IntPtr hWndNewParent);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool MoveWindow(IntPtr hWnd, int x, int y, int width, int height, bool repaint);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y,
            int width, int height, uint flags);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RedrawWindow(IntPtr hWnd, IntPtr updateRect,
            IntPtr updateRegion, uint flags);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);
    }
}
