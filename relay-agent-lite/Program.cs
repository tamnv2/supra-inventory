using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Grpc.Core;
using Google.Cloud.Firestore.V1;
using SupraInventoryRelayAgent;
using Microsoft.Win32;

namespace SupraAgentLite
{
    internal static class Program
    {
        [STAThread] private static int Main(string[] args)
        {
            Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            if (args.SequenceEqual(new[]{"--apply-portable-update"})) return PortableUpdate.Apply();
            if (args.SequenceEqual(new[]{"--self-test"})) return LiteSelfTest.Run();
            using (var mutex = new Mutex(true, @"Local\SUPRA.Agent.Lite.v1", out var first))
            {
                if (!first) return 0;
                using(var form=new MainForm()){
                    if(args.SequenceEqual(new[]{"--autostart"}))form.Shown+=(sender,e)=>{form.WindowState=FormWindowState.Minimized;form.Hide();};
                    Application.Run(form);
                }
            }
            return 0;
        }
    }

    internal static class LocalState
    {
        internal static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SUPRA Agent Lite", "Data");
        private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("SUPRA.Agent.Lite.v1");
        internal static JavaScriptSerializer Json => new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
        internal static string Get(Dictionary<string,object> map, string key) => map != null && map.TryGetValue(key,out var v) ? Convert.ToString(v,CultureInfo.InvariantCulture) ?? "" : "";
        internal static Dictionary<string,object> Map(object v) => v as Dictionary<string,object>;
        internal static string AccountPath(string user) {
            using(var sha=SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(user))).Replace("-","").ToLowerInvariant();
        }
        internal static void Save(string path, object value) {
            Directory.CreateDirectory(Root);
            var target=Path.Combine(Root,path);var temp=target+".tmp";
            var raw=Encoding.UTF8.GetBytes(Json.Serialize(value));
            try {
                var cipher=ProtectedData.Protect(raw,Entropy,DataProtectionScope.CurrentUser);
                File.WriteAllBytes(temp,cipher);
                if(File.Exists(target))File.Replace(temp,target,null);else File.Move(temp,target);
            } finally { Array.Clear(raw,0,raw.Length);if(File.Exists(temp))File.Delete(temp); }
        }
        internal static T Load<T>(string path) where T:class {
            var target=Path.Combine(Root,path);
            if(!File.Exists(target))return null;
            var raw=ProtectedData.Unprotect(File.ReadAllBytes(target),Entropy,DataProtectionScope.CurrentUser);
            try{return Json.Deserialize<T>(Encoding.UTF8.GetString(raw));}finally{Array.Clear(raw,0,raw.Length);}
        }
        internal static void Delete(string path){var target=Path.Combine(Root,path);if(File.Exists(target))File.Delete(target);}
        internal static void Log(string operation,string code){
            try {
                Directory.CreateDirectory(Root);
                var path=Path.Combine(Root,"errors.log");
                if(File.Exists(path)&&new FileInfo(path).Length>262144)File.Delete(path);
                File.AppendAllText(path,DateTime.UtcNow.ToString("o")+" "+operation+" "+Regex.Replace(code??"UNKNOWN",@"[^A-Za-z0-9_:-]","")+"\r\n");
            } catch {}
        }
    }
    internal sealed class ApiException:Exception
    {
        internal readonly int Status;
        internal readonly bool AuthorityRevoked;
        internal ApiException(int status,string code,bool authorityRevoked=false):base(code){Status=status;AuthorityRevoked=authorityRevoked;}
    }
    internal sealed class LiteSession
    {
        public string UserId {get;set;}
        public string Instance {get;set;}
        public string DisplayName {get;set;}
        public string Username {get;set;}
        public string Renewal {get;set;}
        public string ProofMode {get;set;}
    }
    internal sealed class Job
    {
        public string Id {get;set;}
        public string Suffix {get;set;}
        public string Instance {get;set;}
        public string State {get;set;}
        public string Result {get;set;}
        public string Picklist {get;set;}
        public string Agent {get;set;}
        public long SentAt {get;set;}
    }
    // Respect the effective Windows proxy policy. Lite must stop on a route
    // requiring a proxy; it must not change proxy settings or select another network.
    internal sealed class DirectInternetPolicy:IWebProxy
    {
        internal const string Denied="LITE_DIRECT_INTERNET_REQUIRED";
        private static readonly string[] ProxyVariables={"grpc_proxy","https_proxy","http_proxy","all_proxy"};
        public ICredentials Credentials {get;set;}
        private static bool Allowed(Uri target,IWebProxy system,Func<string,string> readVariable){
            return !ProxyVariables.Any(name=>!string.IsNullOrWhiteSpace(readVariable(name)))&&
                (system==null||system.IsBypassed(target));
        }
        internal static void Require(Uri target){
            try{
                if(Allowed(target,WebRequest.DefaultWebProxy,Environment.GetEnvironmentVariable))return;
            }catch(Exception ex){throw new InvalidOperationException(Denied,ex);}
            throw new InvalidOperationException(Denied);
        }
        // Never return a proxy or suppress an enforced system proxy policy.
        public Uri GetProxy(Uri destination){Require(destination);return destination;}
        public bool IsBypassed(Uri host){Require(host);return true;}
        internal static bool IsDenied(Exception ex){
            for(var current=ex;current!=null;current=current.InnerException)
                if(current.Message==Denied)return true;
            return false;
        }
        internal static bool SelfTest(){
            var target=new Uri("https://example.invalid/");
            Func<string,string> empty=name=>null;
            if(!Allowed(target,null,empty)||!Allowed(target,new WebProxy(),empty))return false;
            var proxy=new WebProxy("http://127.0.0.1:9");
            if(Allowed(target,proxy,empty))return false;
            foreach(var name in ProxyVariables)
                if(Allowed(target,null,key=>key==name?"http://127.0.0.1:9":null))return false;
            return IsDenied(new HttpRequestException("fixture",new InvalidOperationException(Denied)))&&
                !IsDenied(new InvalidOperationException("fixture"));
        }
    }
    internal sealed class LiteApi:IDisposable
    {
        internal const string Base="https://inventory.supra.cc.cd";
        internal const string Db="projects/supra-inventory-beta/databases/(default)";
        internal static string ClientVersion {
            get {var v=System.Reflection.Assembly.GetExecutingAssembly().GetName().Version;return new Version(v.Major,v.Minor,v.Build).ToString();}
        }
        private readonly HttpClient http=new HttpClient(new HttpClientHandler { AllowAutoRedirect=false, Proxy=new DirectInternetPolicy() }) {Timeout=TimeSpan.FromSeconds(15)};
        private readonly SemaphoreSlim renewGate=new SemaphoreSlim(1,1);
        internal LiteSession Session {get;private set;}
        private string token="";
        private DateTime expires=DateTime.MinValue;
        internal async Task<Dictionary<string,object>> Call(string route,object payload=null,string bearer=null){
            DirectInternetPolicy.Require(new Uri(Base+route));
            using(var req=new HttpRequestMessage(payload==null?HttpMethod.Get:HttpMethod.Post,Base+route)){
                req.Headers.UserAgent.ParseAdd("SUPRA-Agent-Lite/1.0.0");
                if(!string.IsNullOrEmpty(bearer))req.Headers.Authorization=new AuthenticationHeaderValue("Bearer",bearer);
                if(payload!=null)req.Content=new StringContent(LocalState.Json.Serialize(payload),Encoding.UTF8,"application/json");
                using(var res=await http.SendAsync(req).ConfigureAwait(false)){
                    var map=LocalState.Map(LocalState.Json.DeserializeObject(await res.Content.ReadAsStringAsync().ConfigureAwait(false)));
                    if(map==null)throw new ApiException((int)res.StatusCode,"INVALID_RESPONSE");
                    // Structured relay outcomes are authoritative even when HTTP is non-2xx.
                    if(!res.IsSuccessStatusCode && LocalState.Get(map,"status")=="" &&
                        LocalState.Get(map,"takeover_grant")=="")throw new ApiException((int)res.StatusCode,
                        LocalState.Get(map,"error"),map.TryGetValue("authority_revoked",out var revoked)&&revoked is bool applied&&applied);
                    return map;
                }
            }
        }
        private void Accept(Dictionary<string,object> map,string username){
            var user=LocalState.Map(map["user"]);var next=new LiteSession {
                UserId=LocalState.Get(user,"user_id"),DisplayName=LocalState.Get(user,"display_name"),
                Username=username,Instance=LocalState.Get(map,"agent_instance_id"),Renewal=LocalState.Get(map,"renewal_grant"),ProofMode=LocalState.Get(map,"proof_mode")
            };
            var nextToken=LocalState.Get(map,"id_token");
            if(LocalState.Get(map,"session_channel")!="AGENT_LITE"||!Regex.IsMatch(next.Instance??"",@"\Alite-[0-9a-f]{32}\z")||
                string.IsNullOrEmpty(next.UserId)||string.IsNullOrEmpty(next.Renewal)||string.IsNullOrEmpty(nextToken))throw new ApiException(0,"INVALID_SCOPE");
            if(!int.TryParse(LocalState.Get(map,"expires_in"),out var ttl)||ttl<=0)throw new ApiException(0,"INVALID_EXPIRY");
            LocalState.Save("session.dpapi",next);
            Session=next;token=nextToken;expires=DateTime.UtcNow.AddSeconds(ttl);
        }
        internal async Task<Dictionary<string,object>> Login(string user,string proof){
            var map=await Call("/api/agent-lite/session/login",new {username=user,password=proof,machine=Environment.MachineName,version=ClientVersion});
            if(LocalState.Get(map,"takeover_grant")=="")Accept(map,user);
            return map;
        }
        internal async Task Takeover(string grant,string user){Accept(await Call("/api/agent-lite/session/takeover",new {takeover_grant=grant}),user);}
        internal async Task Restore(){
            Session=LocalState.Load<LiteSession>("session.dpapi");
            if(Session!=null)await Token();
        }
        internal async Task<string> Token(){
            await renewGate.WaitAsync().ConfigureAwait(false);
            try{
                if(Session==null)throw new ApiException(401,"AUTH_REQUIRED");
                if(DateTime.UtcNow.AddSeconds(45)<expires&&!string.IsNullOrEmpty(token))return token;
                var current=Session;
                try {
                    var result=await Call("/api/agent-lite/session/renew",new {renewal_grant=current.Renewal,version=ClientVersion}).ConfigureAwait(false);
                    if(Session?.Instance!=current.Instance||LocalState.Get(result,"agent_instance_id")!=current.Instance)throw new ApiException(401,"SESSION_REPLACED");
                    Accept(result,current.Username);
                }catch(ApiException e){if((e.Status==401||e.Status==403)&&Session?.Instance==current.Instance)Forget();throw;}
                return token;
            }finally{renewGate.Release();}
        }
        internal static bool IsRevoked(ApiException error) =>
            error.Message=="SESSION_REPLACED"||error.Message=="LITE_SESSION_REPLACED"||
            error.Message=="LITE_OPERATOR_REQUIRED"||error.Message=="LITE_SESSION_REQUIRED";
        private async Task<Dictionary<string,object>> AuthenticatedCall(string route,object payload=null){
            var instance=Session?.Instance;
            var bearer=await Token().ConfigureAwait(false);
            if(instance==null||Session?.Instance!=instance)throw new ApiException(401,"SESSION_REPLACED");
            try{
                var result=await Call(route,payload,bearer).ConfigureAwait(false);
                if(LocalState.Get(result,"status")=="SESSION_REPLACED"||Session?.Instance!=instance)
                    throw new ApiException(401,"SESSION_REPLACED");
                return result;
            }catch(ApiException error){
                await renewGate.WaitAsync().ConfigureAwait(false);
                try{
                    if(Session?.Instance==instance){
                        if(IsRevoked(error))Forget();
                        else if(error.Status==401||error.Status==403)expires=DateTime.MinValue;
                    }
                }finally{renewGate.Release();}
                throw;
            }
        }
        internal Task<Dictionary<string,object>> Relay(string route,object payload=null) =>
            AuthenticatedCall("/api/agent-lite/relay/"+route,payload);
        internal async Task Verify(string proof){
            var map=await AuthenticatedCall("/api/agent-lite/session/verify",new {proof});
            if(LocalState.Get(map,"status")!="verified")throw new ApiException(403,"CURRENT_PASSWORD_INVALID");
        }
        internal async Task Logout(string proof){
            var instance=Session?.Instance;
            var map=await AuthenticatedCall("/api/agent-lite/session/logout",new {proof});
            if(LocalState.Get(map,"status")!="ended")throw new ApiException(0,"LOGOUT_NOT_CONFIRMED");
            // Serialize the local session removal with the existing renewal gate.
            // A renewal already in flight must not restore a logged-out session.
            await renewGate.WaitAsync().ConfigureAwait(false);
            try{
                if(Session!=null&&Session.Instance!=instance)throw new ApiException(401,"SESSION_REPLACED");
                Forget();
            }finally{renewGate.Release();}
        }
        internal void Forget(){Session=null;token="";expires=DateTime.MinValue;LocalState.Delete("session.dpapi");}
        public void Dispose(){http.Dispose();renewGate.Dispose();}
    }

    // Uses the same Firestore Listen protocol and exact document target as v195.
    // No recurring result GETs; a lost stream becomes unknown until explicit
    // reconnect or lookup of the original request ID.
    internal sealed class ResultListener:IDisposable
    {
        private Channel channel;
        private readonly object channelGate=new object();
        private bool disposed;
        // Identical to the v195 Costura native resolver; no adjacent DLL or
        // untrusted current-directory native library is accepted.
        internal static void PrepareGrpcNative(){
            var assemblyDirectory=Path.GetDirectoryName(typeof(Channel).Assembly.Location)??"";
            var native=Path.Combine(assemblyDirectory,"win-x64","grpc_csharp_ext.x64.dll");
            if(!File.Exists(native))throw new FileNotFoundException("Embedded gRPC native runtime unavailable.");
            Environment.SetEnvironmentVariable("GRPC_CSHARP_EXT_OVERRIDE_LOCATION",native);
        }
        internal async Task Watch(string id,string token,CancellationToken ct){
            if(!Regex.IsMatch(id,@"\Alite-[0-9]{13}-[0-9a-f]{32}\z"))throw new InvalidOperationException("INVALID_REQUEST_ID");
            var shared=GetChannel();
            var client=new Firestore.FirestoreClient(shared);
            var headers=Headers(token);
            using(var call=client.Listen(headers,cancellationToken:ct)){
                var target=new Target.Types.DocumentsTarget();
                target.Documents.Add(LiteApi.Db+"/documents/relay_poc_jobs/"+id);
                await call.RequestStream.WriteAsync(new ListenRequest{Database=LiteApi.Db,AddTarget=new Target{TargetId=1,Documents=target}}).ConfigureAwait(false);
                while(await call.ResponseStream.MoveNext(ct).ConfigureAwait(false)){
                    var r=call.ResponseStream.Current;
                    if(r.TargetChange?.Cause?.Code>0)throw new ApiException(0,"LISTENER_DENIED");
                    var d=r.DocumentChange?.Document;
                    if(d!=null&&d.Fields.TryGetValue("status",out var status)&&status.StringValue=="ACK")return;
                    if(r.DocumentDelete!=null||r.DocumentRemove!=null)throw new ApiException(0,"RESULT_NOT_AVAILABLE");
                }
                throw new ApiException(0,"LISTENER_CLOSED");
            }
        }
        private Channel GetChannel(){
            DirectInternetPolicy.Require(new Uri("https://firestore.googleapis.com"));
            lock(channelGate){
              if(disposed)throw new ObjectDisposedException(nameof(ResultListener));
              if(channel==null){
                PrepareGrpcNative();
                channel=new Channel("firestore.googleapis.com",443,new SslCredentials());
              }
              return channel;
            }
        }
        private static Metadata Headers(string token)=>new Metadata {{"authorization","Bearer "+token},{"google-cloud-resource-prefix",LiteApi.Db},{"x-goog-request-params","database="+Uri.EscapeDataString(LiteApi.Db)}};
        internal async Task WatchRoster(string token,Action changed,Action connected,CancellationToken ct){
            var client=new Firestore.FirestoreClient(GetChannel());
            var path=LiteApi.Db+"/documents/relay_poc_coordination/lite_roster_signal";
            using(var call=client.Listen(Headers(token),cancellationToken:ct)){
                var target=new Target.Types.DocumentsTarget();target.Documents.Add(path);
                await call.RequestStream.WriteAsync(new ListenRequest{Database=LiteApi.Db,AddTarget=new Target{TargetId=2,Documents=target}}).ConfigureAwait(false);
                var current=false;string revision="";
                while(await call.ResponseStream.MoveNext(ct).ConfigureAwait(false)){
                    var r=call.ResponseStream.Current;var change=r.TargetChange;
                    if(change?.Cause?.Code>0)throw new ApiException(0,"ROSTER_LISTENER_DENIED");
                    var d=r.DocumentChange?.Document;
                    if(d!=null&&d.Name==path&&d.Fields.TryGetValue("revision",out var v)&&v.StringValue!=revision){
                        revision=v.StringValue;if(current)changed();
                    }
                    if(change!=null&&change.TargetChangeType==TargetChange.Types.TargetChangeType.Current&&!current){
                        current=true;connected();changed();
                    }
                    if(current&&(r.DocumentDelete!=null||r.DocumentRemove!=null))changed();
                }
                throw new ApiException(0,"ROSTER_LISTENER_CLOSED");
            }
        }
        public void Dispose(){Channel closing;lock(channelGate){disposed=true;closing=channel;channel=null;}if(closing!=null)_=closing.ShutdownAsync();}
    }

    internal sealed partial class MainForm:Form
    {
        private readonly LiteApi api=new LiteApi();
        private readonly ResultListener listener=new ResultListener();
        private readonly CancellationTokenSource lifetime=new CancellationTokenSource();
        private readonly TextBox username=new TextBox(),password=new TextBox{UseSystemPasswordChar=true},input=new TextBox(),search=new TextBox();
        private readonly Button login=new Button{Text="Đăng nhập"},otp=new Button{Text="Gửi mã OTP"},logout=new Button{Text="Đăng xuất"},
            submit=new Button{Text="Gửi Picklist"},refresh=new Button{Text="Làm mới"},recover=new Button{Text="Tra cứu yêu cầu"},logs=new Button{Text="Nhật ký lỗi"},
            call=new Button{Text="Liên hệ Picker"},chat=new Button{Text="Nhắn tin"},end=new Button{Text="Kết thúc"},kick=new Button{Text="Kích User"};
        private readonly Label status=new Label{AutoSize=true,Text="Chưa đăng nhập"},identity=new Label{AutoSize=true,Text="SUPRA Agent Lite "+LiteApi.ClientVersion};
        private readonly CheckBox startup=new CheckBox{Text="Khởi động cùng Windows",AutoSize=true};
        private readonly DataGridView roster=Grid();
        private readonly Button exit=new Button{Text="Thoát phần mềm"},unlock=new Button{Text="Mở khóa User"};
        private readonly Label primaryStatus=new Label{AutoSize=true,Text="Chưa đăng nhập"};
        private Panel loginPanel,accountPanel;
        private Icon appIcon;
        private readonly NotifyIcon tray=new NotifyIcon{Icon=SystemIcons.Application,Text="SUPRA Agent Lite",Visible=true};
        private readonly List<Job> jobs=new List<Job>();
        private readonly HashSet<string> active=new HashSet<string>(StringComparer.Ordinal);
        private readonly Dictionary<string,long> recoveryOrder=new Dictionary<string,long>(StringComparer.Ordinal);
        private long recoverySequence,rosterEpoch;
        private readonly System.Windows.Forms.Timer contactExpiryTimer=new System.Windows.Forms.Timer();
        private bool admittingSubmit;
        private int inputRevision;
        private DateTime readyAt=DateTime.MinValue,lastReadinessAttempt=DateTime.MinValue;
        private Task<bool> readinessCheck;
        private List<Dictionary<string,object>> people=new List<Dictionary<string,object>>();
        private bool closing,busyAuth,ready,busyRoster,busyUpdate;
        private readonly Button update=new Button{Text="Kiểm tra cập nhật",AutoSize=true};
        private string historyPath="";
        private static DataGridView Grid()=>new DataGridView{Dock=DockStyle.Fill,ReadOnly=true,AllowUserToAddRows=false,AllowUserToDeleteRows=false,RowHeadersVisible=false,AutoSizeColumnsMode=DataGridViewAutoSizeColumnsMode.Fill,SelectionMode=DataGridViewSelectionMode.FullRowSelect,MultiSelect=false,BackgroundColor=Color.White};
        private static FlowLayoutPanel Bar()=>new FlowLayoutPanel{Dock=DockStyle.Fill,AutoSize=true,WrapContents=true,Padding=new Padding(5)};
        private static void Add(FlowLayoutPanel bar,params Control[] controls){foreach(var c in controls)bar.Controls.Add(c);}
        private readonly bool visualFixture;
        private bool layoutEvidenceActive;
        internal MainForm(bool visualFixture=false){
            this.visualFixture=visualFixture;
            Text="SUPRA Agent Lite v"+LiteApi.ClientVersion;Size=new Size(1150,720);MinimumSize=new Size(850,550);Font=new Font("Segoe UI",10);StartPosition=FormStartPosition.CenterScreen;AutoScaleMode=AutoScaleMode.Dpi;
            appIcon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);if(appIcon!=null){Icon=appIcon;tray.Icon=appIcon;}
            BuildFinalLayout();
            roster.Columns.Add("Code","Mã NV");roster.Columns.Add("Name","Họ tên");roster.Columns.Add("Contractor","Nhà thầu");roster.Columns.Add("Version","Phiên bản");roster.Columns.Add("Login","Đăng nhập");roster.Columns.Add("Seen","Hoạt động");roster.Columns.Add("Contact","Liên hệ");
            float[] weights={9,20,11,9,15,15,21};
            int[] widths={72,145,82,70,112,112,115};
            for(int i=0;i<weights.Length;i++){roster.Columns[i].FillWeight=weights[i];roster.Columns[i].MinimumWidth=widths[i];roster.Columns[i].SortMode=DataGridViewColumnSortMode.NotSortable;}
            exit.Click+=async(s,e)=>await Exit();
            unlock.Click+=async(s,e)=>await Safe(UnlockPicker);
            login.Click+=async(s,e)=>await Login();otp.Click+=async(s,e)=>await Safe(async()=>{await api.Call("/api/auth/privileged-code",new{username=username.Text.Trim()});status.Text="Đã yêu cầu mã OTP";});
            logout.Click+=async(s,e)=>await EndSession();
            submit.Click+=async(s,e)=>await Submit();
            input.KeyDown+=async(s,e)=>{if(e.KeyCode==Keys.Enter){e.SuppressKeyPress=true;await Submit();}};
            input.TextChanged+=async(s,e)=>await CheckReadinessWhenTyping();
            contactExpiryTimer.Tick+=(s,e)=>{contactExpiryTimer.Stop();if(!closing&&!IsDisposed&&api.Session!=null)RenderRoster();};
            VisibleChanged+=(s,e)=>{if(Visible&&api.Session!=null&&!closing&&!IsDisposed)RenderRoster();else contactExpiryTimer.Stop();};
            refresh.Click+=async(s,e)=>await Safe(RefreshState);
            recover.Click+=async(s,e)=>await Safe(RecoverAll);
            search.TextChanged+=(s,e)=>RenderRoster();
            // SelectionChanged may run inside DataGridView.Rows.Add/Clear.
            // Never mutate the grid collection or layout from that event.
            roster.SelectionChanged+=(s,e)=>UpdateRosterActionButtons();
            call.Click+=async(s,e)=>await RosterAction("call");chat.Click+=async(s,e)=>await RosterAction("chat");
            end.Click+=async(s,e)=>await RosterAction("end");kick.Click+=async(s,e)=>await RosterAction("kick");
            update.Click+=async(s,e)=>await UpdateApp();
            try{startup.Checked=PortableStartup.Enabled();}catch{startup.Enabled=false;}
            startup.Click+=(s,e)=>{try{PortableStartup.Set(startup.Checked);}catch(Exception ex){try{startup.Checked=PortableStartup.Enabled();}catch{startup.Enabled=false;}Error("STARTUP",ex);}};
            logs.Click+=(s,e)=>{try{Directory.CreateDirectory(LocalState.Root);Process.Start("explorer.exe",LocalState.Root);}catch(Exception ex){Error("LOGS",ex);}};
            var menu=new ContextMenuStrip();menu.Items.Add("Mở Agent Lite",null,(s,e)=>{Show();WindowState=FormWindowState.Normal;Activate();});
            menu.Items.Add("Thoát",null,async(s,e)=>await Exit());tray.ContextMenuStrip=menu;
            tray.DoubleClick+=(s,e)=>{Show();WindowState=FormWindowState.Normal;Activate();};
            Resize+=(s,e)=>{if(WindowState==FormWindowState.Minimized)Hide();};
            FormClosing+=(s,e)=>{if(!closing&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;Hide();}};
            if(!visualFixture)Shown+=async(s,e)=>{
                busyAuth=true;Buttons();
                try{await Safe(async()=>{try{await api.Restore();}finally{if(api.Session!=null)LoadAccount();}if(api.Session!=null){await RefreshState();await RecoverAll();}});}
                finally{busyAuth=false;Buttons();}
            };
            InitializeRosterSync();
            Buttons();
        }
        private Dictionary<string,object> SelectedPicker {
            get {var row=roster.SelectedRows.Count==1?roster.SelectedRows[0].Tag as Dictionary<string,object>:null;
                return IsActionablePicker(row)?row:null;}
        }
        private void Buttons(){
            if(layoutEvidenceActive)return;
            var logged=api.Session!=null;
            // Keep pending job objects for durable same-ID recovery, but never
            // expose another account's rows after the active session is revoked.
            if(!logged){
                ready=false;StopRosterSync();
                // Keep unresolved job records for exact-ID recovery only.
                // Clear the actual rows/tags, not just their visible panel.
                people.Clear();rosterSignature="";
                if(roster.Rows.Count!=0)roster.Rows.Clear();
            }
            loginPanel.Visible=!logged;loginPanel.Parent.Visible=!logged;accountPanel.Visible=logged;logout.Visible=logged;
            primaryStatus.Text=!logged?"Chưa đăng nhập":ready?"PRIMARY sẵn sàng":"PRIMARY chưa sẵn sàng";
            UpdateFinalLayoutState(logged);
            exit.Enabled=!busyAuth&&!busyUpdate&&!busyRoster&&active.Count==0;
            unlock.Enabled=logged&&!busyAuth&&!busyUpdate&&!busyRoster;
            update.Enabled=!busyAuth&&!busyRoster&&!busyUpdate&&active.Count==0;
            login.Enabled=!logged&&!busyAuth&&!busyRoster&&!busyUpdate&&active.Count==0;otp.Enabled=!logged&&!busyAuth&&!busyUpdate;logout.Enabled=logged&&!busyAuth&&!busyUpdate&&!busyRoster&&active.Count==0;
            input.Enabled=CanInput();submit.Enabled=CanInput()&&ready&&!admittingSubmit;
            refresh.Enabled=logged&&!busyAuth&&!busyUpdate&&!busyRoster;recover.Enabled=logged&&!busyAuth&&!busyUpdate&&active.Count<8&&jobs.Any(j=>CanRecover(j,api.Session.Instance,active));recover.Visible=logged&&jobs.Any(j=>CanRecover(j,api.Session.Instance,new HashSet<string>()));
            identity.Text=logged?api.Session.DisplayName:"Chưa đăng nhập";
            UpdateRosterActionButtons();
            ScheduleRosterRefresh();
        }
        private void UpdateRosterActionButtons(){
            if(layoutEvidenceActive)return;
            var p=SelectedPicker;var actions=api.Session!=null&&!busyAuth&&!busyUpdate&&!busyRoster&&p!=null;
            var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            call.Enabled=actions&&ContactUntil(p)<=now;
            chat.Enabled=actions;kick.Enabled=actions;end.Enabled=actions&&ContactActive(p,now)&&LocalState.Get(p,"call_owned")=="True";
        }
        private void Error(string op,Exception e){var directDenied=DirectInternetPolicy.IsDenied(e);var code=directDenied?DirectInternetPolicy.Denied:e is ApiException ae?ae.Message:e.GetType().Name;LocalState.Log(op,code);status.Text=directDenied?"Đường kết nối không được hỗ trợ · Cần Internet trực tiếp được phép":e is HttpRequestException||e is TaskCanceledException?"Không kết nối được · Kiểm tra Internet được phép":"Lỗi: "+code;ready=false;Buttons();}
        private async Task Safe(Func<Task> action){try{await action();}catch(Exception e){Error("REQUEST",e);}finally{Buttons();}}
        private async Task Login(){
            if(busyAuth||api.Session!=null)return;busyAuth=true;Buttons();
            var user=username.Text.Trim();var proof=password.Text;password.Clear();
            try{
                var map=await api.Login(user,proof);var grant=LocalState.Get(map,"takeover_grant");
                if(grant!=""&&MessageBox.Show(this,"Tài khoản đã có phiên Agent. Thay thế phiên hiện tại?","Xác nhận",MessageBoxButtons.YesNo,MessageBoxIcon.Warning)==DialogResult.Yes)await api.Takeover(grant,user);
                if(api.Session!=null){
                    if(api.Session.ProofMode=="PASSWORD")ExitAuthorization.SaveVerifier(VerifierPath(api.Session.UserId),api.Session.UserId,proof);
                    else if(File.Exists(VerifierPath(api.Session.UserId)))File.Delete(VerifierPath(api.Session.UserId));
                    LoadAccount();await Safe(RefreshState);await RecoverAll();
                }
            }catch(Exception ex){Error("LOGIN",ex);}finally{busyAuth=false;Buttons();}
        }
        private void InvalidateRoster(){
            rosterEpoch++;ready=false;readyAt=DateTime.MinValue;people.Clear();rosterSignature="";lastRosterUtc=DateTime.MinValue;contactExpiryTimer.Stop();
            roster.Rows.Clear();Buttons();
        }
        private void ResetAccountView(){
            StopRosterSync();historyPath="";jobs.Clear();recoveryOrder.Clear();recoverySequence=0;lastReadinessAttempt=DateTime.MinValue;InvalidateRoster();
        }
        private void LoadAccount(){
            var session=api.Session;
            if(session==null)return;
            // Clear prior account data before any fallible DPAPI read.
            // Do not enable submit until the new account history is loaded.
            ResetAccountView();
            var key=LocalState.AccountPath(session.UserId);
            var nextPath="pending-"+key+".dpapi";
            var oldPath="history-"+key+".dpapi";
            var current=LocalState.Load<List<Job>>(nextPath)??new List<Job>();
            var previous=LocalState.Load<List<Job>>(oldPath)??new List<Job>();
            jobs.AddRange(current.Concat(previous).Where(IsUnresolved).GroupBy(j=>j.Id,StringComparer.Ordinal).Select(g=>g.First()));
            historyPath=nextPath;Persist();LocalState.Delete(oldPath);RenderRoster();StartRosterSync();
        }
        private static bool IsUnresolved(Job j)=>j.State=="SENDING"||j.State=="PENDING"||j.State=="UNKNOWN";
        private void Persist(){
            if(historyPath=="")return;
            var pending=jobs.Where(IsUnresolved).ToList();
            if(pending.Count==0)LocalState.Delete(historyPath);else LocalState.Save(historyPath,pending);
        }
        private void RenderHistory(){jobs.RemoveAll(j=>!IsUnresolved(j)&&!active.Contains(j.Id));Buttons();}
        internal static bool IsActionablePicker(Dictionary<string,object> row)=>
            LocalState.Get(row,"row_kind")=="PICKER"&&LocalState.Get(row,"channel")=="ANDROID"&&
            LocalState.Get(row,"role")=="PICKER"&&LocalState.Get(row,"can_manage")=="True"&&
            LocalState.Get(row,"user_id")!=""&&long.TryParse(LocalState.Get(row,"generation"),out var g)&&g>0;
        private static string RowKey(Dictionary<string,object> p)=>LocalState.Get(p,"row_kind")+"|"+LocalState.Get(p,"user_id")+"|"+LocalState.Get(p,"generation")+"|"+LocalState.Get(p,"employee_code")+"|"+LocalState.Get(p,"display_name")+"|"+LocalState.Get(p,"login_at");
        private void RenderRoster(){var selected=roster.SelectedRows.Count==1?roster.SelectedRows[0].Tag as Dictionary<string,object>:null;var key=selected==null?"":RowKey(selected);var top=roster.FirstDisplayedScrollingRowIndex;roster.SuspendLayout();try{roster.Rows.Clear();if(api.Session==null)return;var q=search.Text.Trim();foreach(var p in people){
            if(!IsActionablePicker(p))continue;
            string[] row={"employee_code","display_name","contractor_name","app_version","login_at","device_seen_at"};
            var values=row.Select(k=>LocalState.Get(p,k)).ToArray();
            if(q.Length==0||values.Any(x=>x.IndexOf(q,StringComparison.CurrentCultureIgnoreCase)>=0)){
                var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                var contact=ContactActive(p,now)?(LocalState.Get(p,"call_owned")=="True"?"Đang gọi":"Agent khác đang gọi"):ContactUntil(p)>now?"Đang khóa gọi":"PDA sẵn sàng";
                var index=roster.Rows.Add(values.Concat(new[]{contact}).ToArray());roster.Rows[index].Tag=p;
            }
        }roster.ClearSelection();if(key!=""){foreach(DataGridViewRow r in roster.Rows){if(r.Tag is Dictionary<string,object> item&&RowKey(item)==key){roster.CurrentCell=r.Cells[0];r.Selected=true;break;}}}if(top>=0&&top<roster.Rows.Count)roster.FirstDisplayedScrollingRowIndex=top;
        }finally{roster.ResumeLayout();Buttons();ScheduleContactExpiry();}}
        private static long ContactUntil(Dictionary<string,object> row)=>long.TryParse(LocalState.Get(row,"lock_until_ms"),NumberStyles.Integer,CultureInfo.InvariantCulture,out var until)?until:0;
        private static bool ContactActive(Dictionary<string,object> row,long now)=>ContactUntil(row)>now&&LocalState.Get(row,"call_active")=="True";
        private void ScheduleContactExpiry(){
            contactExpiryTimer.Stop();if(closing||IsDisposed||api.Session==null||!Visible)return;
            var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var next=people.Select(ContactUntil).Where(t=>t>now).DefaultIfEmpty(0).Min();
            if(next>now){contactExpiryTimer.Interval=(int)Math.Min(int.MaxValue,Math.Max(1,next-now));contactExpiryTimer.Start();}
        }
        private async Task RefreshState(){
            var instance=api.Session?.Instance;var epoch=rosterEpoch;
            if(instance==null){InvalidateRoster();return;}
            var ownsBusy=!busyRoster;
            if(ownsBusy){busyRoster=true;Buttons();}
            try{
                var rosterResult=await api.Relay("roster");
                if(api.Session?.Instance!=instance||epoch!=rosterEpoch)return;
                if(LocalState.Get(rosterResult,"status")!="OK")throw new ApiException(0,"ROSTER_UNAVAILABLE");
                ready=rosterResult.TryGetValue("ready",out var v)&&v is bool b&&b;readyAt=DateTime.UtcNow;
                status.Text=ready?"Kết nối • PRIMARY sẵn sàng":"PRIMARY chưa sẵn sàng";
                var next=((System.Collections.IEnumerable)rosterResult["rows"]).Cast<object>().Select(LocalState.Map).Where(IsActionablePicker).ToList();
                var signature=LocalState.Json.Serialize(next);if(signature!=rosterSignature){people=next;rosterSignature=signature;RenderRoster();}
                lastRosterUtc=DateTime.UtcNow;UpdateRosterStatus();
            }catch{InvalidateRoster();throw;}
            finally{if(ownsBusy){busyRoster=false;Buttons();}}
        }
        private static string ActionId()=>"lite-act-"+DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+"-"+Guid.NewGuid().ToString("N");
        // Do not infer actual PDA logout from a server receipt. Never replay a
        // kick against a potentially newer session after an ambiguous response.
        internal static bool KickReceiptValid(Dictionary<string,object> response,long generation)=>
            generation>0&&generation<long.MaxValue&&LocalState.Get(response,"status")=="OK"&&
            long.TryParse(LocalState.Get(response,"revoked_generation"),NumberStyles.None,CultureInfo.InvariantCulture,out var next)&&next==generation+1;
        internal static bool SameRosterTarget(Dictionary<string,object> original,Dictionary<string,object> current,string kind){
            if(!IsActionablePicker(original)||!IsActionablePicker(current))return false;
            var user=LocalState.Get(original,"user_id");var generation=LocalState.Get(original,"generation");
            if(user==""||generation==""||user!=LocalState.Get(current,"user_id")||generation!=LocalState.Get(current,"generation"))return false;
            var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if(kind=="call")return ContactUntil(current)<=now;
            if(kind!="end")return kind=="chat"||kind=="kick";
            var callId=LocalState.Get(original,"call_id");
            return callId!=""&&callId==LocalState.Get(current,"call_id")&&ContactActive(current,now)&&LocalState.Get(current,"call_owned")=="True";
        }
        private async Task RosterAction(string kind){
            var target=SelectedPicker;if(target==null||api.Session==null||busyRoster||busyAuth||busyUpdate)return;
            var instance=api.Session.Instance;var epoch=rosterEpoch;
            if(!long.TryParse(LocalState.Get(target,"generation"),out var generation)||generation<=0){InvalidateRosterAndQueueRefresh();status.Text="Phiên Picker không hợp lệ; làm mới.";return;}
            var label=LocalState.Get(target,"display_name");var message="";
            if(kind=="chat"){
                using(var dialog=new Form{Text="Nhắn tin Picker",Width=470,Height=180,StartPosition=FormStartPosition.CenterParent,FormBorderStyle=FormBorderStyle.FixedDialog,MaximizeBox=false,MinimizeBox=false}){
                    var box=new TextBox{Dock=DockStyle.Top,Multiline=true,MaxLength=200,Height=65};
                    var ok=new Button{Text="Gửi",Dock=DockStyle.Bottom,DialogResult=DialogResult.OK};dialog.Controls.Add(box);dialog.Controls.Add(ok);dialog.AcceptButton=ok;
                    if(dialog.ShowDialog(this)!=DialogResult.OK||string.IsNullOrWhiteSpace(box.Text))return;message=box.Text.Trim();
                }
            }else{
                var title=kind=="kick"?"Kích User":kind=="end"?"Kết thúc liên hệ":"Liên hệ Picker";
                if(MessageBox.Show(this,title+" • "+label+"?","Xác nhận",MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes)return;
                if(kind=="kick"&&MessageBox.Show(this,"Xác nhận thu hồi đúng phiên PDA hiện tại?","Kích User · bước 2/2",MessageBoxButtons.YesNo,MessageBoxIcon.Warning)!=DialogResult.Yes)return;
            }
            // A modal dialog pumps the UI message loop. Never send a stale selection
            // under a replacement account or after another roster operation started.
            if(api.Session?.Instance!=instance||busyRoster||busyAuth||busyUpdate)return;
            if(epoch!=rosterEpoch||!SameRosterTarget(target,SelectedPicker,kind)){
                status.Text="Phiên hoặc liên hệ đã thay đổi; chọn lại thiết bị.";
                return;
            }
            busyRoster=true;Buttons();try{
                var id=ActionId();var user=LocalState.Get(target,"user_id");Dictionary<string,object> response;
                if(kind=="kick")response=await api.Relay("kick",new{user_id=user,generation,request_id=id});
                else response=await api.Relay("contact",new{user_id=user,generation,request_id=id,kind,message,call_id=LocalState.Get(target,"call_id")});
                var outcome=LocalState.Get(response,"status");
                if(outcome!="OK")throw new ApiException(0,"ROSTER_"+outcome);
                if(kind=="kick"&&!KickReceiptValid(response,generation))throw new ApiException(0,"LITE_KICK_UNCERTAIN");
                // Preserve the authoritative outcome even if the following
                // read-only reconciliation fails. A receipt is not PDA FIELD proof.
                var receipt=kind=="kick"?"Đã thu hồi phiên máy chủ; chờ PDA cập nhật.":"Đã gửi thao tác tới hệ thống.";
                try{await RefreshState();status.Text=receipt;}
                catch(Exception refreshError){Error("ROSTER_REFRESH_AFTER_ACTION",refreshError);status.Text=receipt+" Chưa làm mới được danh sách.";if(api.Session?.Instance==instance)QueueRosterRefresh();}
            }catch(Exception e){
                if(kind=="kick"){
                    if(api.Session?.Instance==instance)InvalidateRosterAndQueueRefresh();
                    else InvalidateRoster();
                    Error("ROSTER_KICK",e);
                    if(e is ApiException failure&&failure.AuthorityRevoked)
                        status.Text="Đã thu hồi phiên máy chủ; chưa xác nhận tín hiệu PDA. Không kích lại tự động.";
                }else Error("ROSTER_ACTION",e);
            }finally{busyRoster=false;Buttons();}
        }
        private bool CanInput()=>api.Session!=null&&!busyAuth&&!busyUpdate&&historyPath!=""&&active.Count<8;
        private async Task<bool> ReadinessCore(string instance){
            lastReadinessAttempt=DateTime.UtcNow;
            try{
                var result=await api.Relay("readiness");
                if(api.Session?.Instance!=instance)return false;
                ready=LocalState.Get(result,"status")=="OK"&&LocalState.Get(result,"ready")=="True";readyAt=DateTime.UtcNow;
                status.Text=ready?"PRIMARY sẵn sàng":"PRIMARY chưa sẵn sàng · chưa gửi Picklist";return ready;
            }catch(Exception ex){Error("READINESS",ex);return false;}finally{readinessCheck=null;Buttons();}
        }
        private Task<bool> CheckReadiness(){
            if(api.Session==null)return Task.FromResult(false);
            if(ready&&(DateTime.UtcNow-readyAt).TotalSeconds<10)return Task.FromResult(true);
            return readinessCheck??(readinessCheck=ReadinessCore(api.Session.Instance));
        }
        private async Task CheckReadinessWhenTyping(){
            var revision=++inputRevision;var instance=api.Session?.Instance;
            if(!CanInput()||ready||!Regex.IsMatch(input.Text.Trim(),@"\A[0-9]{3,20}\z"))return;
            await Task.Delay(300);
            if(!IsDisposed&&!closing&&instance!=null&&api.Session?.Instance==instance&&revision==inputRevision&&!admittingSubmit&&
                (DateTime.UtcNow-lastReadinessAttempt).TotalSeconds>=3)await CheckReadiness();
        }
        private async Task Submit(){
            if(!CanInput()||admittingSubmit)return;var suffix=input.Text.Trim();
            if(!Regex.IsMatch(suffix,@"\A[0-9]{3,20}\z")){status.Text="Picklist phải gồm 3–20 chữ số";return;}
            if(jobs.Any(j=>j.Instance==api.Session.Instance&&j.Suffix==suffix&&(j.State=="PENDING"||j.State=="SENDING"||j.State=="UNKNOWN"))){status.Text="Đã có yêu cầu cùng Picklist chưa xác định; tra cứu yêu cầu cũ.";return;}
            var instance=api.Session.Instance;admittingSubmit=true;Buttons();
            try{
                if(!await CheckReadiness()||!CanInput()||api.Session?.Instance!=instance||input.Text.Trim()!=suffix)return;
            }finally{admittingSubmit=false;Buttons();}
            var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var job=new Job{Id="lite-"+now+"-"+Guid.NewGuid().ToString("N"),Suffix=suffix,Instance=api.Session.Instance,State="SENDING",SentAt=now};
            jobs.Add(job);active.Add(job.Id);input.Clear();Buttons();RenderHistory();
            try{
                Persist(); // Durable local identity before any network mutation.
                var map=await api.Relay("submit",new{request_id=job.Id,suffix=job.Suffix});Apply(job,map);
                if(job.State=="NOT_READY"&&api.Session?.Instance==job.Instance&&input.Text.Length==0)input.Text=job.Suffix;
                if(job.State=="PENDING")await Observe(job);
            }catch(Exception ex){job.State="UNKNOWN";Error("SUBMIT",ex);}finally{active.Remove(job.Id);Persist();RenderHistory();Buttons();}
        }
        private void Apply(Job j,Dictionary<string,object> map){
            var state=LocalState.Get(map,"status");
            if(state=="ACK"){j.State="ACK";j.Result=LocalState.Get(map,"lookup_status");j.Picklist=LocalState.Get(map,"resolved_picklist_code");j.Agent=LocalState.Get(map,"agent_login_name");status.Text="Picklist "+j.Suffix+" • "+j.Result;}
            else if(state=="NOT_FOUND"){j.State="UNKNOWN";j.Result="NOT_FOUND";}
            else if(state=="SESSION_REPLACED"){j.State="UNKNOWN";j.Result=state;ready=false;}
            else{j.State=state=="PENDING"||state=="NOT_READY"||state=="REQUEST_EXPIRED"?state:"UNKNOWN";j.Result=LocalState.Get(map,"reason");if(state=="NOT_READY")ready=false;status.Text="Picklist "+j.Suffix+" • "+(j.Result!=""?j.Result:j.State);}
            Persist();RenderHistory();
        }
        private async Task Observe(Job j){
            using(var ct=CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token)){
                ct.CancelAfter(TimeSpan.FromSeconds(50));
                try{
                    await listener.Watch(j.Id,await api.Token(),ct.Token);
                    Apply(j,await api.Relay("result/"+j.Id));
                }catch(Exception ex){
                    j.State="UNKNOWN";j.Result="Cần tra cứu lại";status.Text="Chưa xác định kết quả • Tra cứu yêu cầu";LocalState.Log("LISTEN",ex.GetType().Name);
                    // One authoritative read on permission denial, never a resubmit
                    // or recurring poll. This also fences a remotely replaced session.
                    if((ex is ApiException ae&&ae.Message=="LISTENER_DENIED")||
                        (ex is RpcException rpc&&(rpc.StatusCode==StatusCode.PermissionDenied||rpc.StatusCode==StatusCode.Unauthenticated))){
                        try{Apply(j,await api.Relay("result/"+j.Id));}catch(Exception err){Error("RESULT_AUTH",err);}
                    }
                }
            }
        }
        private static bool CanRecover(Job j,string instance,HashSet<string> inFlight)=>j!=null&&instance!=null&&j.Instance==instance&&!string.IsNullOrEmpty(j.Id)&&IsUnresolved(j)&&!inFlight.Contains(j.Id);
        private static Job[] RecoveryBatch(IEnumerable<Job> source,string instance,HashSet<string> inFlight,Dictionary<string,long> order)=>
            source.Where(j=>CanRecover(j,instance,inFlight)).OrderBy(j=>order.TryGetValue(j.Id,out var previous)?previous:0)
                .ThenBy(j=>j.SentAt).Take(Math.Max(0,8-inFlight.Count)).ToArray();
        private async Task Recover(Job j){
            var instance=api.Session?.Instance;
            if(active.Count>=8||!CanRecover(j,instance,active)||!active.Add(j.Id))return;
            recoveryOrder[j.Id]=++recoverySequence;
            Buttons();try{Apply(j,await api.Relay("result/"+j.Id));if(j.State=="PENDING"&&api.Session?.Instance==instance)await Observe(j);}
            finally{active.Remove(j.Id);Persist();RenderHistory();Buttons();}
        }
        private async Task RecoverAll(){var instance=api.Session?.Instance;if(instance==null)return;var batch=RecoveryBatch(jobs,instance,active,recoveryOrder);await Task.WhenAll(batch.Select(j=>Safe(()=>Recover(j))));}
        internal static bool RecoveryAndContactSelfTest(){
            var pending=Enumerable.Range(1,12).Select(i=>new Job{Id=i.ToString(),Instance="a",State="UNKNOWN",SentAt=i}).ToList();
            pending.Add(new Job{Id="other",Instance="b",State="UNKNOWN"});pending.Add(new Job{Id="terminal",Instance="a",State="NOT_READY"});
            var inFlight=new HashSet<string>{"1","2","3","4","5","6","7"};var order=new Dictionary<string,long>{{"8",1}};
            var batch=RecoveryBatch(pending,"a",inFlight,order);
            if(batch.Length!=1||batch[0].Id!="9")return false;
            inFlight.Add("9");if(RecoveryBatch(pending,"a",inFlight,order).Length!=0)return false;
            inFlight.Clear();if(RecoveryBatch(pending,"a",inFlight,order).Length!=8||CanRecover(pending.Last(),"a",inFlight)||CanRecover(pending[pending.Count-2],"a",inFlight))return false;
            var row=new Dictionary<string,object>{{"lock_until_ms",60000L},{"call_active",true}};
            return ContactActive(row,59999)&&!ContactActive(row,60000)&&ContactUntil(null)==0;
        }
        private async Task EndSession(){
            var session=api.Session;
            if(session==null||active.Count!=0||busyAuth||busyRoster||busyUpdate)return;
            busyAuth=true;Buttons();
            try{
                using(var dialog=new AgentPasswordVerificationDialog(session.Username,"Đăng xuất Agent Lite","Nhập mật khẩu hoặc OTP hiện tại.","Đăng xuất")){
                    if(dialog.ShowDialog(this)!=DialogResult.OK)return;
                    if(api.Session?.Instance!=session.Instance||active.Count!=0||busyRoster||busyUpdate)return;
                    await Safe(async()=>{await api.Logout(dialog.PasswordValue);ResetAccountView();status.Text="Đã đăng xuất";});
                }
            }finally{busyAuth=false;Buttons();}
        }
        internal bool RevokedViewSelfTest(){
            if(api.Session!=null)return false;
            jobs.Add(new Job{Id="synthetic",State="UNKNOWN",SentAt=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()});
            people.Add(new Dictionary<string,object>{{"display_name","synthetic"}});
            roster.Rows.Add("synthetic");
            // The real SelectionChanged handler must never clear rows while
            // DataGridView is still constructing them.
            if(roster.Rows.Count!=1)return false;
            ready=true;rosterSignature="synthetic";Buttons();
            if(roster.Rows.Count!=0||people.Count!=0||rosterSignature!=""||ready||submit.Enabled||call.Enabled||kick.Enabled||unlock.Enabled||jobs.Count!=1)return false;
            var target=new Dictionary<string,object>{{"row_kind","PICKER"},{"channel","ANDROID"},{"role","PICKER"},{"can_manage",true},{"user_id","synthetic"},{"generation",4},{"call_id","call-a"},{"call_active",true},{"call_owned",true},{"lock_until_ms",DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+60000}};
            var changed=new Dictionary<string,object>(target){{"extra","updated"}};
            if(!SameRosterTarget(target,changed,"kick")||!SameRosterTarget(target,changed,"end")||SameRosterTarget(target,null,"kick"))return false;
            changed["generation"]=5;if(SameRosterTarget(target,changed,"kick"))return false;
            changed["generation"]=4;changed["call_id"]="call-b";if(SameRosterTarget(target,changed,"end"))return false;
            changed["call_id"]="call-a";changed["call_owned"]=false;if(SameRosterTarget(target,changed,"end"))return false;
            changed["can_manage"]=false;if(SameRosterTarget(target,changed,"kick"))return false;
            changed["can_manage"]=true;changed["row_kind"]="STABLE";if(IsActionablePicker(changed))return false;
            changed["row_kind"]="PICKER";changed["channel"]="WEB";if(IsActionablePicker(changed))return false;
            changed["channel"]="ANDROID";changed["generation"]=0;if(IsActionablePicker(changed))return false;
            if(IsUnresolved(new Job{State="ACK"})||!IsUnresolved(new Job{State="UNKNOWN"}))return false;
            if(!RosterPermissionDenied(new ApiException(0,"ROSTER_LISTENER_DENIED"))||
               !RosterPermissionDenied(new RpcException(new Status(StatusCode.PermissionDenied,"synthetic")))||
               !RosterPermissionDenied(new RpcException(new Status(StatusCode.Unauthenticated,"synthetic")))||
               RosterPermissionDenied(new RpcException(new Status(StatusCode.Unavailable,"synthetic")))||
               !RosterPermissionDenied(new InvalidOperationException(DirectInternetPolicy.Denied))||
               RosterRetryDelay(60000,true,false)!=2000||RosterRetryDelay(2000,false,true)!=300000||
               RosterRetryDelay(8000,false,false)!=8000||RosterRetryDelay(300000,false,false)!=60000)return false;
            people.Add(new Dictionary<string,object>{{"display_name","stale"}});roster.Rows.Add("stale");rosterSignature="stale";
            InvalidateRosterAndQueueRefresh();
            if(roster.Rows.Count!=0||people.Count!=0||ready||rosterSignature!=""||jobs.Count!=1||submit.Enabled||!rosterDirty||rosterDebounce.Enabled)return false;
            historyPath="synthetic-history";roster.Rows.Add("synthetic");ResetAccountView();
            return roster.Rows.Count==0&&jobs.Count==0&&people.Count==0&&historyPath==""&&roster.Columns.Count==7&&exit.Text=="Thoát phần mềm"&&!rosterDirty;
        }
        private static string VerifierPath(string user)=>Path.Combine(LocalState.Root,"exit-"+LocalState.AccountPath(user)+".dpapi");
        private async Task<bool> AuthorizeExit(string title){
            if(active.Count!=0||busyAuth||busyRoster)return false;
            var session=api.Session;if(session==null)return true;
            busyAuth=true;Buttons();
            try{using(var dialog=new AgentPasswordVerificationDialog(session.Username,title,"Nhập mật khẩu hoặc OTP hiện tại.","Xác nhận")){
                if(dialog.ShowDialog(this)!=DialogResult.OK)return false;
                var proof=dialog.PasswordValue;
                if(api.Session?.Instance!=session.Instance||active.Count!=0||busyRoster)return false;
                try{await api.Verify(proof);return api.Session?.Instance==session.Instance&&active.Count==0&&!busyRoster;}
                catch(HttpRequestException){return api.Session?.Instance==session.Instance&&session.ProofMode=="PASSWORD"&&ExitAuthorization.Verify(VerifierPath(session.UserId),session.UserId,proof);}
                catch(TaskCanceledException){return api.Session?.Instance==session.Instance&&session.ProofMode=="PASSWORD"&&ExitAuthorization.Verify(VerifierPath(session.UserId),session.UserId,proof);}
                catch(InvalidOperationException e) when(DirectInternetPolicy.IsDenied(e)){return api.Session?.Instance==session.Instance&&session.ProofMode=="PASSWORD"&&ExitAuthorization.Verify(VerifierPath(session.UserId),session.UserId,proof);}
                catch(Exception e){Error("EXIT_VERIFY",e);return false;}
            }}finally{busyAuth=false;Buttons();}
        }
        private async Task Exit(){Show();Activate();if(busyUpdate||!await AuthorizeExit("Thoát SUPRA Agent Lite"))return;closing=true;Close();}
        private async Task UpdateApp(){
            if(!update.Enabled)return;busyUpdate=true;Buttons();
            try{
                var manifest=await Task.Run(()=>LiteUpdater.Check());
                if(manifest==null){status.Text="Agent Lite đang ở phiên bản mới nhất.";return;}
                if(MessageBox.Show(this,"Cập nhật Agent Lite lên "+manifest.Version+"?","Cập nhật",MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes)return;
                var portable=await Task.Run(()=>LiteUpdater.Download(manifest));
                if(!await AuthorizeExit("Xác nhận cập nhật Agent Lite"))return;
                LiteUpdater.Prepare(manifest,portable);closing=true;Close();
            }catch(Exception e){Error("UPDATE",e);}finally{busyUpdate=false;if(!IsDisposed)Buttons();}
        }
        protected override void OnFormClosed(FormClosedEventArgs e){StopRosterSync();contactExpiryTimer.Dispose();rosterFallback?.Dispose();rosterDebounce?.Dispose();lifetime.Cancel();tray.Visible=false;tray.Dispose();if(appIcon!=null)appIcon.Dispose();listener.Dispose();api.Dispose();lifetime.Dispose();base.OnFormClosed(e);}
    }
    internal static class LiteSelfTest
    {
        internal static int Run(){
            try{
                if(LocalState.AccountPath("a")==LocalState.AccountPath("b"))return 1;
                var id="lite-"+DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+"-"+Guid.NewGuid().ToString("N");
                if(!Regex.IsMatch(id,@"\Alite-[0-9]{13}-[0-9a-f]{32}\z"))return 2;
                var file="selftest-"+Guid.NewGuid().ToString("N")+".dpapi";
                try{LocalState.Save(file,new List<Job>{new Job{Id=id,State="UNKNOWN"}});if(LocalState.Load<List<Job>>(file)[0].Id!=id)return 3;}finally{LocalState.Delete(file);}
                using(var form=new MainForm(true)){
                    if(!form.Text.Contains("Lite")||!form.RevokedViewSelfTest()||!form.FinalLayoutSelfTest()||!MainForm.RecoveryAndContactSelfTest())return 4;
                    var evidence=Environment.GetEnvironmentVariable("SUPRA_LITE_UI_EVIDENCE_DIR");
                    if(!string.IsNullOrWhiteSpace(evidence))form.CaptureFinalLayoutEvidence(evidence);
                }
                var kickReceipt=new Dictionary<string,object>{{"status","OK"},{"revoked_generation",8L}};
                if(!MainForm.KickReceiptValid(kickReceipt,7)||MainForm.KickReceiptValid(kickReceipt,8)||
                    MainForm.KickReceiptValid(new Dictionary<string,object>{{"status","OK"}},7)||
                    MainForm.KickReceiptValid(new Dictionary<string,object>{{"status","UNKNOWN"},{"revoked_generation",8L}},7))return 8;
                if(!LiteApi.IsRevoked(new ApiException(401,"SESSION_REPLACED"))||
                    !LiteApi.IsRevoked(new ApiException(409,"LITE_SESSION_REPLACED"))||
                    !LiteApi.IsRevoked(new ApiException(403,"LITE_OPERATOR_REQUIRED"))||
                    LiteApi.IsRevoked(new ApiException(403,"CURRENT_PASSWORD_INVALID"))||
                    LiteApi.IsRevoked(new ApiException(401,"INVALID_AUTH_TOKEN")))return 7;
                if(!LiteUpdater.SelfTest())return 6;
                if(!DirectInternetPolicy.SelfTest())return 9;
                // Load the real embedded native gRPC runtime without contacting a provider.
                ResultListener.PrepareGrpcNative();
                var channel=new Channel("127.0.0.1",1,ChannelCredentials.Insecure);
                channel.ShutdownAsync().GetAwaiter().GetResult();
                return 0;
            }catch(Exception ex){LocalState.Log("SELF_TEST",ex.GetType().Name);return 5;}
        }
    }
}
