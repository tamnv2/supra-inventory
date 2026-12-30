using System;
using System.Drawing;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace SupraInventoryRelayAgent
{
    internal sealed partial class AgentForm
    {
        readonly ComboBox _confirmMode = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Visible=false };
        readonly Panel _apiPage = new Panel { Dock=DockStyle.Fill, Visible=false };
        readonly Label _apiState = new Label { TextAlign=ContentAlignment.MiddleCenter, Dock=DockStyle.Fill };
        readonly TextBox _apiText = new TextBox { UseSystemPasswordChar=true, MaxLength=32768, Dock=DockStyle.Fill, ShortcutsEnabled=false };
        readonly Button _apiApply = new Button { Text="Kiểm tra phiên", AutoSize=true, Height=32 };
        readonly Button _apiPaste = new Button { Text="Dán cURL (bash)", AutoSize=true, Height=32 };
        readonly Button _apiClear = new Button { Text="Xoá phiên API", AutoSize=true, Height=32 };
        readonly object _apiLane = new object();
        volatile Hy1PicklistClient _hy1;
        volatile bool _apiMode;
        volatile bool _apiChecking;
        int _apiEpoch;
        bool _bindingMode;
        string _apiMessage = "Dán phiên HY1 từ Copy as cURL (bash)";
        volatile string _apiWarning = "";
        void SetApiWarning(string warning)
        {
            warning=warning ?? "";
            if (string.Equals(_apiWarning,warning,StringComparison.Ordinal)) return;
            _apiWarning=warning;
            Ui(()=>RenderApi());
        }
        static bool IsHy1Operator(AgentSession actor)
        {
            return FirestoreVpsReclaim.IsVps(actor) || FirestoreVpsReclaim.IsOwner(actor);
        }
        bool IsHy1Operator()
        {
            lock (_sessionLock) return HasAgentSession() && IsHy1Operator(_session);
        }
        bool ApiReady() { return _apiMode && IsHy1Operator() && _hy1 != null; }

        void InitHy1Mode()
        {
            _confirmMode.Items.AddRange(new object[]{"Website","API HY1"});
            _confirmMode.SelectedIndex = 0;
            _confirmMode.SelectionChangeCommitted += (sender,e) =>
            {
                if (_bindingMode) return;
                if (!IsHy1Operator() || !ApiIdle() || (_confirmMode.SelectedIndex==1 && _supraBrowser!=null && _supraBrowser.IsDesktopSelected())) { ShowApiBusy(); return; }
                ResetApi(_confirmMode.SelectedIndex == 1);
                if (!_apiMode) { ActivateEmbeddedWmsTab(); Task.Run(()=>EnsureD128BrowserReadyPath()); }
            };
            _wmsWebToolbar.Controls.Add(_confirmMode);
            var layout=(TableLayoutPanel)_wmsWebViewport.Parent;
            var host=new Panel { Dock=DockStyle.Fill, Margin=Padding.Empty };
            layout.SuspendLayout();
            try
            {
                layout.Controls.Remove(_wmsWebViewport);
                host.Controls.Add(_wmsWebViewport);
                host.Controls.Add(_apiPage);
                layout.Controls.Add(host,0,1);
            }
            finally { layout.ResumeLayout(true); }
            var group = new TableLayoutPanel { ColumnCount=1, RowCount=3, Width=470, Height=166 };
            group.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));
            foreach (int height in new[]{74,36,56}) group.RowStyles.Add(new RowStyle(SizeType.Absolute,height));
            var actions = new FlowLayoutPanel { AutoSize=true, Anchor=AnchorStyles.Top, WrapContents=false };
            actions.Controls.AddRange(new Control[]{_apiPaste,_apiApply,_apiClear});
            group.Controls.Add(_apiState,0,0);
            group.Controls.Add(_apiText,0,1);
            group.Controls.Add(actions,0,2);
            _apiPage.Controls.Add(group);
            _apiPage.Resize += (sender,e) => {
                group.Width=Math.Min(470,Math.Max(1,_apiPage.ClientSize.Width-16));
                group.Location=new Point(Math.Max(0,(_apiPage.ClientSize.Width-group.Width)/2),
                    Math.Max(0,(_apiPage.ClientSize.Height-group.Height)/2));
            };

            _apiPaste.Click += (sender,e) => PasteApi();
            _apiText.KeyDown += (sender,e) => {
                if (e.Control && e.KeyCode==Keys.V) { e.SuppressKeyPress=true; PasteApi(); }
            };
            _apiApply.Click += (sender,e) => CheckApi();
            _apiClear.Click += (sender,e) => { if (ApiIdle()) ResetApi(true); else ShowApiBusy(); };
        }

        void PasteApi()
        {
            if (!_apiMode || !IsHy1Operator() || _apiChecking || _hy1 != null) return;
            try
            {
                string value=Clipboard.GetText();
                _apiText.Text=value.Length>32768 ? "" : value.Replace("\\\r\n"," ").Replace("\\\n"," ").Replace("\r"," ").Replace("\n"," ");
                _apiText.ClearUndo();
            }
            catch { _apiText.Clear(); }
        }

        bool ApiIdle()
        {
            return !_apiChecking && E196BrowserIdle();
        }
        void ShowApiBusy()
        {
            RenderApi();
            MessageBox.Show(this,"Hãy tắt Web Desktop và chờ tác vụ hiện tại hoàn tất.","Xác nhận PickList");
        }

        void DropApi()
        {
            Interlocked.Increment(ref _apiEpoch);
            var old=Interlocked.Exchange(ref _hy1,null);
            if (old!=null) old.Dispose();
        }
        void ResetApi(bool enabled)
        {
            DropApi();
            _apiMode=enabled && IsHy1Operator();
            _apiText.Clear();
            _apiText.ClearUndo();
            _apiMessage="Dán phiên HY1 từ Copy as cURL (bash)";
            _apiWarning="";
            ApiChanged();
        }
        void ApiChanged()
        {
            var leader=_leaderCoordinator;
            if (leader!=null) leader.RequestRoleRefreshBeforeBusiness();
            Ui(() => { RenderApi(); ReconcileOperationalReadiness(); });
        }
        void RenderApi()
        {
            bool allowed=IsHy1Operator();
            if (_confirmMode.Items.Count==0)
            {
                if (!allowed || !(_wmsWebViewport.Parent is TableLayoutPanel)) return;
                InitHy1Mode();
            }
            if (!allowed && (_apiMode || _hy1!=null))
            {
                DropApi();
                _apiMode=false;
                _apiText.Clear();
                _apiText.ClearUndo();
            }
            _bindingMode=true;
            _confirmMode.Visible=allowed;
            LayoutE143WebToolbar();
            _confirmMode.Enabled=!_apiChecking;
            _confirmMode.SelectedIndex=_apiMode ? 1 : 0;
            _bindingMode=false;
            _wmsWebViewport.Visible=!_apiMode;
            _apiPage.Visible=_apiMode;
            if (!_apiMode) return;
            _wmsCapture.Enabled=_wmsDesktop.Enabled=_wmsTest.Enabled=_wmsLogout.Enabled=_e196ClearBrowserSession.Enabled=false;
            bool ready=ApiReady();
            RenderApiStatus();
            _apiText.Visible=_apiPaste.Visible=_apiApply.Visible=!ready;
            _apiText.Enabled=_apiPaste.Enabled=_apiApply.Enabled=!_apiChecking;
            _apiClear.Visible=ready;
        }

        // Refresh from the same local HA authority as the Agent header, regardless
        // of hidden WebView state. No additional poll or promotion.
        void RenderApiStatus()
        {
            if (!_apiMode) return;
            bool ready=ApiReady();
            var coordinator=_leaderCoordinator;
            var role=Hy1UiStatus.Role(coordinator!=null,coordinator!=null && coordinator.IsLeader,
                coordinator!=null && coordinator.IsTransportHealthy,coordinator!=null && coordinator.CanPollBusiness);
            _apiState.Text=ready ? (_apiWarning.Length>0 ? "API HY1 · "+_apiWarning :
                "API HY1 hợp lệ")+"\r\n"+role : _apiMessage;
            _apiState.ForeColor=ready && _apiWarning.Length==0 ? D173Sample2Colors(D173IsDarkThemeActive()).Success : _apiPage.ForeColor;
            _supraCardTitle.Text=ready ? (_apiWarning.Length>0 ? "Supra | API HY1 đang khôi phục" : "Supra | API HY1 hợp lệ") : "Supra | Chờ phiên API HY1";
            _supraCardTitle.ForeColor=ready ? D173Sample2Colors(D173IsDarkThemeActive()).Success : D173Sample2Colors(D173IsDarkThemeActive()).Error;
        }
        async void CheckApi()
        {
            if (!_apiMode || !IsHy1Operator() || _apiChecking || _hy1!=null) return;
            var epoch=Interlocked.Increment(ref _apiEpoch);
            _apiChecking=true;
            _apiMessage="Đang xác thực phiên HY1 với WMS…";
            RenderApi();
            Hy1PicklistClient next=null;
            try
            {
                try { next=Hy1PicklistClient.Parse(_apiText.Text); }
                finally { _apiText.Clear(); _apiText.ClearUndo(); }
                await Task.Run(() => { lock(_apiLane) {
                    if (epoch!=_apiEpoch || !IsHy1Operator()) throw new OperationCanceledException();
                    next.Validate();
                    // Best effort only: the authenticated session remains valid with no pending Picklists
                    // or a temporarily unavailable list. First queued work can retry.
                    try { next.Lookup(()=>epoch==_apiEpoch && IsHy1Operator()); }
                    catch (Exception) { Log("HY1 initial snapshot unavailable; on-demand retry"); }
                } });
                lock (_sessionLock)
                {
                    if (epoch!=_apiEpoch || !_apiMode || !IsHy1Operator()) return;
                    _hy1=next;
                }
                next=null;
                _apiWarning="";
                _apiMessage="Phiên API HY1 hợp lệ. Không cần có Picklist để đăng nhập.";
            }
            catch (Exception error) { _apiMessage=Hy1PicklistClient.Describe(error); }
            finally
            {
                if (next!=null) next.Dispose();
                _apiChecking=false;
                if (!IsDisposed && !Disposing && epoch==_apiEpoch && IsHy1Operator())
                {
                    ApiChanged();
                    MessageBox.Show(this,_apiMessage,"Xác nhận PickList",MessageBoxButtons.OK,
                        ApiReady()?MessageBoxIcon.Information:MessageBoxIcon.Warning);
                }
            }
        }
    }
}
