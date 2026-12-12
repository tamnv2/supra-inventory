using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace SupraInventoryWebView2Host
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try
            {
                ImmutableWmsExclusionGuard.RejectRemoteMode(args);
                var options = HostOptions.Parse(args);
                Application.Run(new BrowserForm(options));
            }
            catch (Exception ex)
            {
                try
                {
                    File.AppendAllText(
                        Path.Combine(Path.GetTempPath(), "supra-webview2-host.log"),
                        DateTime.UtcNow.ToString("o") + " HOST_FAIL type=" + ex.GetType().Name + Environment.NewLine);
                }
                catch { }
                Environment.ExitCode = 2;
            }
        }
    }

    internal sealed class HostOptions
    {
        internal string Url = "";
        internal string Profile = "";
        internal string Runtime = "";
        internal int DebugPort;
        internal bool ProtectedDefault;

        internal static HostOptions Parse(string[] args)
        {
            var value = new HostOptions();
            foreach (var arg in args ?? new string[0])
            {
                if (arg.StartsWith("--url=", StringComparison.Ordinal)) value.Url = arg.Substring(6);
                else if (arg.StartsWith("--profile=", StringComparison.Ordinal)) value.Profile = arg.Substring(10);
                else if (arg.StartsWith("--runtime=", StringComparison.Ordinal)) value.Runtime = arg.Substring(10);
                else if (arg.StartsWith("--debug-port=", StringComparison.Ordinal)) int.TryParse(arg.Substring(13), out value.DebugPort);
                else if (arg == "--protected-default") value.ProtectedDefault = true;
            }
            if (!Uri.TryCreate(value.Url, UriKind.Absolute, out var url) ||
                !string.Equals(url.Scheme, "https", StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(url.Host, "wms-supra.winmart.vn", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Invalid Supra URL.");
            if (value.DebugPort <= 0 || value.DebugPort > 65535) throw new InvalidOperationException("Invalid debug port.");
            if (string.IsNullOrWhiteSpace(value.Profile)) throw new InvalidOperationException("Missing profile path.");
            if (string.IsNullOrWhiteSpace(value.Runtime) ||
                !File.Exists(Path.Combine(value.Runtime, "msedgewebview2.exe")))
                throw new InvalidOperationException("Fixed WebView2 Runtime is unavailable.");
            Directory.CreateDirectory(value.Profile);
            return value;
        }
    }

    internal sealed class BrowserForm : Form
    {
        private readonly HostOptions _options;
        private readonly WebView2 _web = new WebView2 { Dock = DockStyle.Fill };
        private CoreWebView2Environment _environment;
        private WebView2 _activeWeb;
        private readonly List<WebView2> _childWebViews = new List<WebView2>();
        // E141: Agent-owned local window message; this is an operator input guard,
        // never a security boundary against a privileged Windows process.
        internal const int InputShieldMessage = 0x8000 + 0x341;
        // Native Host14 repaint request after cross-process embedding.
        internal const int PresentationSyncMessage = 0x8000 + 0x342;
        // Agent queries this status after the queued WinForms callback has run.
        // 0=none, 1=queued, 2=host hidden, 3=controller missing,
        // 4=view hidden, 5=size invalid, 6=redraw requested, 7=callback failed.
        internal const int PresentationStatusMessage = 0x8000 + 0x343;
        private int _e196PresentationStatus;
        private bool _presentationSyncQueued;
        private bool _inputProtected;
        private bool _allowHostExit;
        private void ApplyInputShield()
        {
            // Disabling the WinForms WebView2 HWND blocks physical mouse/keyboard
            // input without injecting JavaScript or disabling CDP automation.
            // The CDP interface continues to target the existing renderer.
            foreach (var view in _childWebViews)
                if (view != null && !view.IsDisposed) view.Enabled = !_inputProtected;
            if (!_web.IsDisposed) _web.Enabled = !_inputProtected;
            Text = _inputProtected
                ? "SUPRA Confirm PickList · Agent [CHỈ XEM]"
                : "SUPRA Confirm PickList · Agent [CHO PHÉP THAO TÁC]";
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == InputShieldMessage)
            {
                // Only the Agent's authenticated UI requests unlock. The host
                // accepts the window message, not any WMS page script.
                _inputProtected = m.WParam != IntPtr.Zero;
                ApplyInputShield();
                m.Result = new IntPtr(1);
                return;
            }
            if (m.Msg == PresentationSyncMessage)
            {
                QueuePresentationSync();
                m.Result = new IntPtr(1);
                return;
            }
            if (m.Msg == PresentationStatusMessage)
            {
                m.Result = new IntPtr(_e196PresentationStatus);
                return;
            }
            base.WndProc(ref m);
            if (m.Msg == 0x0005 /* WM_SIZE */ || m.Msg == 0x0047 /* WM_WINDOWPOSCHANGED */)
                QueuePresentationSync();
        }

        // Host14: synchronize the active controller on its own UI thread.
        // Never navigate/recreate WMS, alter authentication or lift the input shield.
        private void QueuePresentationSync()
        {
            if (_presentationSyncQueued || IsDisposed || !IsHandleCreated) return;
            _presentationSyncQueued = true;
            _e196PresentationStatus = 1;
            try
            {
                BeginInvoke(new Action(() =>
                {
                    _presentationSyncQueued = false;
                    if (IsDisposed || !Visible)
                    {
                        _e196PresentationStatus = 2;
                        return;
                    }
                    if (_activeWeb == null || _activeWeb.IsDisposed ||
                        _activeWeb.CoreWebView2 == null)
                    {
                        _e196PresentationStatus = 3;
                        return;
                    }
                    // WebView2 WinForms exposes Control bounds, not the
                    // CoreWebView2Controller object. A one-pixel native resize
                    // forces its own internal controller to synchronize after
                    // cross-process SetParent without touching navigation.
                    var view = _activeWeb;
                    if (!view.Visible)
                    {
                        _e196PresentationStatus = 4;
                        return;
                    }
                    if (view.Width < 2 || view.Height < 2)
                    {
                        _e196PresentationStatus = 5;
                        return;
                    }
                    var width = view.Width;
                    var height = view.Height;
                    view.Size = new Size(width, height - 1);
                    view.Size = new Size(width, height);
                    view.Invalidate(true);
                    _e196PresentationStatus = 6;
                }));
            }
            catch (InvalidOperationException)
            {
                _presentationSyncQueued = false;
                _e196PresentationStatus = 7;
            }
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            // Prevent F5/Ctrl+R/keyboard shortcuts from reaching the WMS HWND.
            if (_inputProtected) return true;
            return base.ProcessCmdKey(ref msg, keyData);
        }
        // D167: a read-only SKU export lives in a different hidden WebView2
        // with the SAME managed environment/profile. Never replace the Confirm tab.
        private WebView2 _skuExportWeb;

        internal BrowserForm(HostOptions options)
        {
            _options = options;
            // Host12 remains compatible with Agent166 (no new switch). Only
            // Agent167 explicitly opts in to fail-closed protection before UI.
            _inputProtected = options.ProtectedDefault;
            Text = "SUPRA Confirm PickList · Agent";
            Width = 1360;
            Height = 900;
            // E185: Host13 must initialize its WebView2 on a real display
            // viewport before Agent re-parents the exact owned HWND. The
            // former (-32000,-32000) start left WebView2 DOM ready but its
            // compositor unpainted after docking on affected Windows hosts.
            // Keep the managed profile and window identity unchanged.
            ShowInTaskbar = !options.ProtectedDefault;
            StartPosition = FormStartPosition.CenterScreen;
            Controls.Add(_web);
            FormClosing += (_, e) =>
            {
                // The user cannot close the managed WMS window while protected.
                // Agent-controlled shutdown still closes the host normally.
                if (_inputProtected && !_allowHostExit && e.CloseReason == CloseReason.UserClosing)
                    e.Cancel = true;
            };
            Shown += async (_, __) => await InitializeSafeAsync();
        }

        private async Task InitializeSafeAsync()
        {
            try
            {
                await InitializeAsync();
            }
            catch (Exception ex)
            {
                try
                {
                    File.AppendAllText(
                        Path.Combine(Path.GetTempPath(), "supra-webview2-host.log"),
                        DateTime.UtcNow.ToString("o") + " INIT_FAIL type=" + ex.GetType().Name + Environment.NewLine);
                }
                catch { }
                Environment.ExitCode = 2;
                _allowHostExit = true;
                try { Close(); } catch { }
            }
        }

        private async Task InitializeAsync()
        {
            if (!Environment.Is64BitProcess)
                throw new BadImageFormatException("SUPRA WebView2 host phải chạy tiến trình x64.");

            var loaderFolder = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "loader", "x64");
            var loaderPath = Path.Combine(loaderFolder, "WebView2Loader.dll");
            if (!File.Exists(loaderPath))
                throw new FileNotFoundException("Thiếu WebView2Loader.dll x64.", loaderPath);

            CoreWebView2Environment.SetLoaderDllFolderPath(loaderFolder);

            GrantAppContainerReadBestEffort(_options.Runtime);
            var envOptions = new CoreWebView2EnvironmentOptions(
                "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + _options.DebugPort);
            _environment = await CoreWebView2Environment.CreateAsync(_options.Runtime, _options.Profile, envOptions);
            await ConfigureWebViewAsync(_web);
            _activeWeb = _web;
            ApplyInputShield();
            _web.Source = new Uri(_options.Url);
            QueuePresentationSync();
        }

        private async Task ConfigureWebViewAsync(WebView2 view, bool isSkuSideView = false)
        {
            await view.EnsureCoreWebView2Async(_environment);
            view.CoreWebView2.Settings.IsPasswordAutosaveEnabled = true;
            view.CoreWebView2.Settings.IsGeneralAutofillEnabled = true;
            view.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
            view.CoreWebView2.Settings.IsStatusBarEnabled = false;
            // SKU export is a hidden read-only side view: never disable its renderer.
            if (!isSkuSideView) view.Enabled = !_inputProtected;
            view.CoreWebView2.NewWindowRequested += HandleNewWindowRequested;
            view.CoreWebView2.ProcessFailed += (_, __) =>
            {
                try
                {
                    BeginInvoke(new Action(() =>
                    {
                        // A read-only SKU side-page renderer crash must never
                        // terminate the user-confirmation browser or its WMS
                        // session. The export attempt fails independently.
                        if (ReferenceEquals(view, _skuExportWeb))
                        {
                            try { Controls.Remove(view); view.Dispose(); } catch { }
                            _skuExportWeb = null;
                            return;
                        }
                        Environment.ExitCode = 3;
                        _allowHostExit = true;
                        Close();
                    }));
                }
                catch { }
            };
        }

        private async void HandleNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            var deferral = e.GetDeferral();
            try
            {
                Uri target;
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out target) ||
                    !string.Equals(target.Scheme, "https", StringComparison.OrdinalIgnoreCase) ||
                    !string.Equals(target.Host, "wms-supra.winmart.vn", StringComparison.OrdinalIgnoreCase))
                {
                    e.Handled = true;
                    return;
                }

                if (string.Equals(target.AbsolutePath,
                        "/sft3/app/saleorder/auto-pickpack-confirm", StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(target.Fragment,"#d167-sku-readonly",StringComparison.Ordinal))
                {
                    // Only this uniquely marked side tab is hidden. It first
                    // loads the previously registered WMS page, then uses the
                    // actual visible WMS Bin Inventory menu to navigate. No
                    // guessed report route, navigation of the real Confirm tab,
                    // or change to v67 popup semantics for any other request.
                    if (_skuExportWeb != null)
                    {
                        var retiredSku = _skuExportWeb;
                        _skuExportWeb = null;
                        try { Controls.Remove(retiredSku); retiredSku.Dispose(); } catch { }
                    }
                    var skuChild = new WebView2 { Width = 1, Height = 1, Visible = false };
                    Controls.Add(skuChild);
                    await ConfigureWebViewAsync(skuChild, true);
                    skuChild.CoreWebView2.DownloadStarting += OnSkuDownloadStarting;
                    _skuExportWeb = skuChild;
                    e.NewWindow = skuChild.CoreWebView2;
                    e.Handled = true;
                    // Do not change _activeWeb, visibility, focus, Confirm DOM,
                    // WMS login, confirmation counters or refresh timers.
                    return;
                }

                // v67: preserve real browser new-window/opener semantics inside the owned
                // WebView2 environment instead of converting the request into Navigate().
                // This keeps the same dedicated profile while giving Supra a genuine child
                // browsing context, matching the Probe v2 field-success path.
                var child = new WebView2
                {
                    Dock = DockStyle.Fill,
                    Visible = false
                };
                Controls.Add(child);
                await ConfigureWebViewAsync(child);
                _childWebViews.Add(child);

                e.NewWindow = child.CoreWebView2;
                e.Handled = true;

                if (_activeWeb != null)
                    _activeWeb.Visible = false;

                _activeWeb = child;
                child.Enabled = !_inputProtected;
                child.Visible = true;
                child.BringToFront();
                TrimRetiredChildren();
                QueuePresentationSync();
            }
            catch
            {
                e.Handled = true;
            }
            finally
            {
                deferral.Complete();
            }
        }

        private void OnSkuDownloadStarting(object sender, CoreWebView2DownloadStartingEventArgs e)
        {
            // Never persist arbitrary browser downloads into the SKU directory.
            // Only a bounded read-only HY1 Bin Inventory Excel export is allowed.
            var url = e.DownloadOperation?.Uri ?? "";
            var name = Path.GetFileName(e.ResultFilePath ?? "");
            Uri origin;
            var permitted = (Uri.TryCreate(url, UriKind.Absolute, out origin) &&
                ((origin.Scheme == "https" &&
                    string.Equals(origin.Host, "api-supra.winmart.vn", StringComparison.OrdinalIgnoreCase))
                 || (url.StartsWith("blob:https://wms-supra.winmart.vn/", StringComparison.OrdinalIgnoreCase))));
            if (!permitted || !name.EndsWith(".xlsx", StringComparison.OrdinalIgnoreCase) ||
                (name.IndexOf("BIN", StringComparison.OrdinalIgnoreCase) < 0 &&
                 name.IndexOf("INVENTORY", StringComparison.OrdinalIgnoreCase) < 0))
            {
                e.Cancel = true;
                return;
            }
            try
            {
                var parent = Directory.GetParent(_options.Profile);
                if (parent == null) throw new IOException("SKU export directory missing.");
                var folder = Path.Combine(parent.FullName, "D167SkuDownloads");
                Directory.CreateDirectory(folder);
                e.ResultFilePath = Path.Combine(folder,
                    "D167_BIN_INVENTORY_" + DateTime.UtcNow.ToString("yyyyMMdd_HHmmss_fff") + ".xlsx");
            }
            catch
            {
                e.Cancel = true;
            }
        }

        private void TrimRetiredChildren()
        {
            // Keep the active child and its immediate predecessor so genuine opener
            // semantics remain available. Older hidden WebViews only consume RAM and
            // can accumulate during a long 16-hour Agent session.
            while (_childWebViews.Count > 2)
            {
                var retired = _childWebViews[0];
                _childWebViews.RemoveAt(0);
                if (ReferenceEquals(retired, _activeWeb)) continue;
                try { Controls.Remove(retired); } catch { }
                try { retired.Dispose(); } catch { }
            }
        }

        private static void GrantAppContainerReadBestEffort(string path)
        {
            foreach (var sid in new[] { "*S-1-15-2-2", "*S-1-15-2-1" })
            {
                try
                {
                    using (var process = Process.Start(new ProcessStartInfo
                    {
                        FileName = "icacls.exe",
                        Arguments = "\"" + path.Replace("\"", "") + "\" /grant " + sid + ":(OI)(CI)(RX)",
                        UseShellExecute = false,
                        CreateNoWindow = true
                    }))
                    {
                        process?.WaitForExit(5000);
                    }
                }
                catch { }
            }
        }
    }

}
