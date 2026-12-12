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
using System.Net.WebSockets;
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
        internal ApiException(int status,string code):base(code){Status=status;}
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
    internal sealed class LiteApi:IDisposable
    {
        internal const string Base="https://inventory.supra.cc.cd";
        internal const string Db="projects/supra-inventory-beta/databases/(default)";
        internal static string ClientVersion {
            get {var v=System.Reflection.Assembly.GetExecutingAssembly().GetName().Version;return new Version(v.Major,v.Minor,v.Build).ToString();}
        }
        private readonly HttpClient http=new HttpClient(new HttpClientHandler { AllowAutoRedirect=false }) {Timeout=TimeSpan.FromSeconds(15)};
        private readonly SemaphoreSlim renewGate=new SemaphoreSlim(1,1);
        internal LiteSession Session {get;private set;}
        private string token="";
        private DateTime expires=DateTime.MinValue;
        internal async Task<Dictionary<string,object>> Call(string route,object payload=null,string bearer=null){
            using(var req=new HttpRequestMessage(payload==null?HttpMethod.Get:HttpMethod.Post,Base+route)){
                req.Headers.UserAgent.ParseAdd("SUPRA-Agent-Lite/1.0.0");
                if(!string.IsNullOrEmpty(bearer))req.Headers.Authorization=new AuthenticationHeaderValue("Bearer",bearer);
                if(payload!=null)req.Content=new StringContent(LocalState.Json.Serialize(payload),Encoding.UTF8,"application/json");
                using(var res=await http.SendAsync(req).ConfigureAwait(false)){
                    var map=LocalState.Map(LocalState.Json.DeserializeObject(await res.Content.ReadAsStringAsync().ConfigureAwait(false)));
                    if(map==null)throw new ApiException((int)res.StatusCode,"INVALID_RESPONSE");
                    // Structured relay outcomes are authoritative even when HTTP is non-2xx.
                    if(!res.IsSuccessStatusCode && LocalState.Get(map,"status")=="" &&
                        LocalState.Get(map,"takeover_grant")=="")throw new ApiException((int)res.StatusCode,LocalState.Get(map,"error"));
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
                    if(!MatchesSession(Session,current.Instance)||LocalState.Get(result,"agent_instance_id")!=current.Instance)
                        throw new ApiException(401,"SESSION_REPLACED");
                    Accept(result,current.Username);
                }catch(ApiException e){if((e.Status==401||e.Status==403)&&MatchesSession(Session,current.Instance))Forget();throw;}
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
        internal async Task RosterEvents(Func<Task> changed,CancellationToken ct){
            var instance=Session?.Instance;var bearer=await Token();
            if(instance==null||Session?.Instance!=instance)throw new ApiException(401,"SESSION_REPLACED");
            using(var socket=new ClientWebSocket())
            using(var connection=CancellationTokenSource.CreateLinkedTokenSource(ct)){
                var remaining=expires-DateTime.UtcNow-TimeSpan.FromSeconds(35);
                if(remaining<=TimeSpan.Zero)throw new ApiException(401,"ROSTER_TOKEN_EXPIRING");
                connection.CancelAfter(remaining);
                socket.Options.KeepAliveInterval=Timeout.InfiniteTimeSpan;
                socket.Options.SetRequestHeader("Authorization","Bearer "+bearer);
                using(var connect=CancellationTokenSource.CreateLinkedTokenSource(connection.Token)){
                    connect.CancelAfter(TimeSpan.FromSeconds(15));
                    await socket.ConnectAsync(new Uri("wss://inventory.supra.cc.cd/api/agent-lite/relay/roster-stream"),connect.Token);
                }
                var bytes=new byte[256];
                while(!connection.IsCancellationRequested&&Session?.Instance==instance){
                    int count=0;WebSocketReceiveResult frame;
                    do{
                        frame=await socket.ReceiveAsync(new ArraySegment<byte>(bytes,count,bytes.Length-count),connection.Token);
                        if(frame.MessageType==WebSocketMessageType.Close)return;
                        count+=frame.Count;
                        if(count==bytes.Length&&!frame.EndOfMessage)throw new ApiException(0,"ROSTER_FRAME_TOO_LARGE");
                    }while(!frame.EndOfMessage);
                    if(frame.MessageType!=WebSocketMessageType.Text||Encoding.UTF8.GetString(bytes,0,count)!="{\"type\":\"roster_changed\"}")throw new ApiException(0,"ROSTER_INVALID_FRAME");
                    if(Session?.Instance!=instance)return;
                    await changed();
                }
            }
        }
        internal Task<Dictionary<string,object>> Relay(string route,object payload=null) =>
            AuthenticatedCall("/api/agent-lite/relay/"+route,payload);
        internal async Task Verify(string proof){
            var map=await AuthenticatedCall("/api/agent-lite/session/verify",new {proof});
            if(LocalState.Get(map,"status")!="verified")throw new ApiException(403,"CURRENT_PASSWORD_INVALID");
        }
        internal static bool MatchesSession(LiteSession current,string instance) =>
            current!=null&&!string.IsNullOrEmpty(instance)&&string.Equals(current.Instance,instance,StringComparison.Ordinal);
        internal async Task Logout(string proof){
            var instance=Session?.Instance;
            var map=await AuthenticatedCall("/api/agent-lite/session/logout",new {proof});
            if(LocalState.Get(map,"status")!="ended")throw new ApiException(0,"LOGOUT_NOT_CONFIRMED");
            // Drain a renewal already in flight before deleting the local grant.
            // A late renew response must never resurrect a completed logout.
            await renewGate.WaitAsync().ConfigureAwait(false);
            try{
                if(MatchesSession(Session,instance))Forget();
                else if(Session!=null)throw new ApiException(401,"SESSION_REPLACED");
            }finally{renewGate.Release();}
        }
        private void Forget(){Session=null;token="";expires=DateTime.MinValue;LocalState.Delete("session.dpapi");}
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
            Channel shared;
            lock(channelGate){
              if(disposed)throw new ObjectDisposedException(nameof(ResultListener));
              if(channel==null){
                PrepareGrpcNative();
                var target=new Uri("https://firestore.googleapis.com");
                var proxy=WebRequest.DefaultWebProxy?.GetProxy(target);
                if(proxy!=null&&proxy.Host!=target.Host)Environment.SetEnvironmentVariable("grpc_proxy",proxy.GetLeftPart(UriPartial.Authority));
                channel=new Channel("firestore.googleapis.com",443,new SslCredentials());
              }
              shared=channel;
            }
            var client=new Firestore.FirestoreClient(shared);
            var headers=new Metadata {{"authorization","Bearer "+token},{"google-cloud-resource-prefix",LiteApi.Db},{"x-goog-request-params","database="+Uri.EscapeDataString(LiteApi.Db)}};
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
        public void Dispose(){Channel closing;lock(channelGate){disposed=true;closing=channel;channel=null;}if(closing!=null)_=closing.ShutdownAsync();}
    }

    internal sealed class MainForm:Form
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
        private readonly ComboBox rosterFilter=new ComboBox{DropDownStyle=ComboBoxStyle.DropDownList,Width=132};
        private readonly DateTimePicker historyDay=new DateTimePicker{Format=DateTimePickerFormat.Custom,CustomFormat="dd/MM/yyyy",Width=120,Value=DateTimeOffset.UtcNow.ToOffset(TimeSpan.FromHours(7)).Date};
        private readonly DataGridView history=Grid(),roster=Grid();
        private readonly NotifyIcon tray=new NotifyIcon{Icon=SystemIcons.Application,Text="SUPRA Agent Lite",Visible=true};
        private readonly List<Job> jobs=new List<Job>();
        private readonly HashSet<string> active=new HashSet<string>(StringComparer.Ordinal);
        private readonly Dictionary<string,long> recoveryOrder=new Dictionary<string,long>(StringComparer.Ordinal);
        private long recoverySequence;
        private List<Dictionary<string,object>> people=new List<Dictionary<string,object>>();
        private bool closing,busyAuth,ready,busyRoster,busyUpdate,rosterDirty,rosterRefreshScheduled,recoverOnConnect,admittingSubmit;
        private long rosterEpoch;
        private int inputRevision;
        private DateTime readyAt=DateTime.MinValue,lastReadinessAttempt=DateTime.MinValue;
        private Task<bool> readinessCheck;
        private readonly Dictionary<string,long> kickedGenerations=new Dictionary<string,long>(StringComparer.Ordinal);
        private CancellationTokenSource rosterWatch;
        private readonly System.Windows.Forms.Timer rosterParityTimer=new System.Windows.Forms.Timer{Interval=300000};
        private DateTime lastRosterSnapshot=DateTime.MinValue;
        private readonly System.Windows.Forms.Timer contactExpiryTimer=new System.Windows.Forms.Timer();
        private readonly List<FlowLayoutPanel> alignedBars=new List<FlowLayoutPanel>();
        private readonly Button update=new Button{Text="Kiểm tra cập nhật",AutoSize=true};
        private string historyPath="";
        private static DataGridView Grid(){
            var grid=new DataGridView{Dock=DockStyle.Fill,ReadOnly=true,AllowUserToAddRows=false,AllowUserToDeleteRows=false,RowHeadersVisible=false,AutoSizeColumnsMode=DataGridViewAutoSizeColumnsMode.Fill,SelectionMode=DataGridViewSelectionMode.FullRowSelect,MultiSelect=false,BackgroundColor=Color.White};
            grid.DefaultCellStyle.Alignment=DataGridViewContentAlignment.MiddleLeft;
            grid.ColumnHeadersDefaultCellStyle.Alignment=DataGridViewContentAlignment.MiddleLeft;
            return grid;
        }
        private FlowLayoutPanel Bar(){var bar=new FlowLayoutPanel{Dock=DockStyle.Fill,AutoSize=true,WrapContents=true,Padding=new Padding(5)};alignedBars.Add(bar);return bar;}
        private static void Add(FlowLayoutPanel bar,params Control[] controls){
            foreach(var c in controls){c.Anchor=AnchorStyles.None;c.Margin=new Padding(4,3,4,3);bar.Controls.Add(c);}
        }
        internal MainForm(){
            Text="SUPRA Agent Lite v"+LiteApi.ClientVersion;Size=new Size(1150,720);MinimumSize=new Size(850,550);Font=new Font("Segoe UI",10);StartPosition=FormStartPosition.CenterScreen;
            var root=new TableLayoutPanel{Dock=DockStyle.Fill,RowCount=5,ColumnCount=1};root.RowStyles.Add(new RowStyle(SizeType.AutoSize));root.RowStyles.Add(new RowStyle(SizeType.AutoSize));root.RowStyles.Add(new RowStyle(SizeType.AutoSize));root.RowStyles.Add(new RowStyle(SizeType.Percent,100));root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            Controls.Add(root);username.Width=145;password.Width=150;input.Width=185;search.Width=220;
            var auth=Bar();Add(auth,identity,new Label{Text="Tài khoản",AutoSize=true},username,new Label{Text="Mật khẩu / OTP",AutoSize=true},password,login,otp,logout);root.Controls.Add(auth,0,0);
            var action=Bar();Add(action,new Label{Text="Picklist",AutoSize=true},input,submit,refresh,recover,logs,update,startup);root.Controls.Add(action,0,1);
            var filter=Bar();rosterFilter.Items.AddRange(new object[]{"Tất cả","PDA Picker","Agent Stable","Agent Lite","Web","PDA khác"});rosterFilter.SelectedIndex=0;
            Add(filter,new Label{Text="Tìm nhân sự",AutoSize=true},search,rosterFilter,call,chat,end,kick,status);root.Controls.Add(filter,0,2);
            var split=new SplitContainer{Dock=DockStyle.Fill,Orientation=Orientation.Horizontal};root.Controls.Add(split,0,3);
            split.Panel1.Controls.Add(roster);
            var historyLayout=new TableLayoutPanel{Dock=DockStyle.Fill,RowCount=2,ColumnCount=1};
            historyLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));historyLayout.RowStyles.Add(new RowStyle(SizeType.Percent,100));
            var historyBar=Bar();Add(historyBar,new Label{Text="Lịch sử ngày (VN)",AutoSize=true},historyDay);
            historyLayout.Controls.Add(historyBar,0,0);historyLayout.Controls.Add(history,0,1);split.Panel2.Controls.Add(historyLayout);
            roster.Columns.Add("Kind","Loại");roster.Columns.Add("Code","Mã NV");roster.Columns.Add("Name","Họ tên / Máy");roster.Columns.Add("Contractor","Nhà thầu");roster.Columns.Add("Version","Phiên bản");roster.Columns.Add("Login","Đăng nhập");roster.Columns.Add("Seen","Hoạt động");roster.Columns.Add("Contact","Liên hệ");
            history.Columns.Add("Time","Thời gian");history.Columns.Add("Input","Đã gửi");history.Columns.Add("State","Trạng thái");history.Columns.Add("Result","Kết quả");history.Columns.Add("Picklist","Picklist");history.Columns.Add("Agent","Agent xử lý");
            root.Controls.Add(new Label{Text="SUPRA Agent Lite • Không điều phối HA / WMS",Dock=DockStyle.Fill,AutoSize=true},0,4);
            foreach(var b in new[]{login,otp,logout,submit,refresh,recover,logs,call,chat,end,kick})b.AutoSize=true;
            login.Click+=async(s,e)=>await Login();otp.Click+=async(s,e)=>await Safe(async()=>{await api.Call("/api/auth/privileged-code",new{username=username.Text.Trim()});status.Text="Đã yêu cầu mã OTP";});
            logout.Click+=async(s,e)=>await EndSession();
            submit.Click+=async(s,e)=>await Submit();
            input.KeyDown+=async(s,e)=>{if(e.KeyCode==Keys.Enter){e.SuppressKeyPress=true;await Submit();}};
            input.TextChanged+=async(s,e)=>await CheckReadinessWhenTyping();
            refresh.Click+=async(s,e)=>await Safe(RefreshState);
            recover.Click+=async(s,e)=>{if(history.CurrentRow?.Tag is Job j)await Safe(()=>Recover(j));};
            search.TextChanged+=(s,e)=>RenderRoster();rosterFilter.SelectedIndexChanged+=(s,e)=>RenderRoster();
            roster.SelectionChanged+=(s,e)=>Buttons();
            call.Click+=async(s,e)=>await RosterAction("call");chat.Click+=async(s,e)=>await RosterAction("chat");
            end.Click+=async(s,e)=>await RosterAction("end");kick.Click+=async(s,e)=>await RosterAction("kick");
            update.Click+=async(s,e)=>await UpdateApp();
            historyDay.ValueChanged+=(s,e)=>RenderHistory();history.SelectionChanged+=(s,e)=>Buttons();
            try{startup.Checked=PortableStartup.Enabled();}catch{startup.Enabled=false;}
            startup.Click+=(s,e)=>{try{PortableStartup.Set(startup.Checked);}catch(Exception ex){try{startup.Checked=PortableStartup.Enabled();}catch{startup.Enabled=false;}Error("STARTUP",ex);}};
            logs.Click+=(s,e)=>{try{Directory.CreateDirectory(LocalState.Root);Process.Start("explorer.exe",LocalState.Root);}catch(Exception ex){Error("LOGS",ex);}};
            var menu=new ContextMenuStrip();menu.Items.Add("Mở Agent Lite",null,(s,e)=>{Show();WindowState=FormWindowState.Normal;Activate();});menu.Items.Add("Thoát",null,async(s,e)=>await Exit());tray.ContextMenuStrip=menu;
            tray.DoubleClick+=(s,e)=>{Show();WindowState=FormWindowState.Normal;Activate();};
            Resize+=(s,e)=>{if(WindowState==FormWindowState.Minimized)Hide();};
            FormClosing+=(s,e)=>{if(!closing&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;BeginInvoke(new Action(async()=>await Exit()));}};
            rosterParityTimer.Tick+=(s,e)=>QueueParityRefresh();
            contactExpiryTimer.Tick+=(s,e)=>{contactExpiryTimer.Stop();if(!closing&&!IsDisposed&&api.Session!=null)RenderRoster();};
            VisibleChanged+=(s,e)=>{if(closing||IsDisposed)return;if(Visible){QueueParityRefresh();RenderRoster();}UpdateParityTimer();ScheduleContactExpiry();};
            Shown+=async(s,e)=>{
                busyAuth=true;Buttons();
                try{await Safe(async()=>{
                    try{await api.Restore();}
                    finally{
                        // A temporary network failure must not strand a cached
                        // session without its existing reconnect path.
                        if(api.Session!=null){LoadAccount();StartRosterWatch();}
                    }
                });}finally{busyAuth=false;Buttons();}
            };
            Buttons();
        }
        private Dictionary<string,object> SelectedPicker {
            get {var row=roster.CurrentRow?.Tag as Dictionary<string,object>;
                return LocalState.Get(row,"row_kind")=="PICKER"&&LocalState.Get(row,"can_manage")=="True"?row:null;}
        }
        private void UpdateParityTimer(){
            if(closing||IsDisposed||api.Session==null||!Visible||rosterWatch==null)rosterParityTimer.Stop();
            else if(!rosterParityTimer.Enabled)rosterParityTimer.Start();
        }
        private void QueueParityRefresh(){
            if(api.Session==null||!Visible||closing||rosterWatch==null||!IsHandleCreated)return;
            if((DateTime.UtcNow-lastRosterSnapshot).TotalMinutes>=5){recoverOnConnect=true;rosterDirty=true;Buttons();}
        }
        private static long ContactUntil(Dictionary<string,object> row){
            return long.TryParse(LocalState.Get(row,"lock_until_ms"),NumberStyles.Integer,CultureInfo.InvariantCulture,out var until)?until:0;
        }
        private static bool ContactActive(Dictionary<string,object> row,long now){
            return ContactUntil(row)>now&&LocalState.Get(row,"call_active")=="True";
        }
        private void ScheduleContactExpiry(){
            contactExpiryTimer.Stop();
            if(closing||IsDisposed||api.Session==null||!Visible)return;
            var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            // One local deadline; no server polling or additional authority.
            long next=people.Where(p=>LocalState.Get(p,"row_kind")=="PICKER")
                .Select(ContactUntil).Where(t=>t>now).DefaultIfEmpty(0).Min();
            if(next>now){
                contactExpiryTimer.Interval=(int)Math.Min(int.MaxValue,Math.Max(1,next-now));
                contactExpiryTimer.Start();
            }
        }
        private void Buttons(){
            if(closing||IsDisposed)return;
            UpdateParityTimer();
            var logged=api.Session!=null;
            // Keep pending job objects for durable same-ID recovery, but never
            // expose another account's rows after the active session is revoked.
            if(!logged){ready=false;StopRosterWatch();}
            if(logged&&rosterDirty&&!rosterRefreshScheduled&&!busyAuth&&!busyRoster&&!busyUpdate&&!closing&&IsHandleCreated){
                rosterRefreshScheduled=true;BeginInvoke(new Action(async()=>{
                    rosterRefreshScheduled=false;
                    if(IsDisposed||closing||api.Session==null||busyAuth||busyRoster||busyUpdate)return;
                    if(rosterDirty){
                        rosterDirty=false;var epoch=rosterEpoch;var instance=api.Session?.Instance;
                        await Safe(RefreshState);
                        if(recoverOnConnect&&epoch==rosterEpoch&&api.Session?.Instance==instance&&instance!=null){recoverOnConnect=false;_ = RecoverAll();}
                    }
                }));
            }
            roster.Visible=logged;history.Visible=logged;historyDay.Enabled=logged;
            update.Enabled=!busyAuth&&!busyRoster&&!busyUpdate&&active.Count==0;
            login.Enabled=!logged&&!busyAuth&&!busyRoster&&!busyUpdate&&active.Count==0;otp.Enabled=!logged&&!busyAuth&&!busyUpdate;logout.Enabled=logged&&!busyAuth&&!busyUpdate&&!busyRoster&&active.Count==0;
            input.Enabled=CanInput();submit.Enabled=CanInput()&&ready&&!admittingSubmit;
            refresh.Enabled=logged&&!busyAuth&&!busyUpdate&&!busyRoster;recover.Enabled=logged&&!busyAuth&&!busyUpdate&&active.Count<8&&history.CurrentRow?.Tag is Job pending&&CanRecover(pending,api.Session.Instance,active);
            identity.Text=logged?"SUPRA Agent Lite "+LiteApi.ClientVersion+" • "+api.Session.DisplayName:"SUPRA Agent Lite "+LiteApi.ClientVersion;
            var p=SelectedPicker;var actions=logged&&!busyAuth&&!busyUpdate&&!busyRoster&&p!=null;
            var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            call.Enabled=actions&&ContactUntil(p)<=now;
            chat.Enabled=actions;kick.Enabled=actions;end.Enabled=actions&&ContactActive(p,now)&&LocalState.Get(p,"call_owned")=="True";
        }
        private void Error(string op,Exception e){var code=e is ApiException ae?ae.Message:e.GetType().Name;LocalState.Log(op,code);status.Text="Lỗi: "+code;ready=false;Buttons();}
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
                    LoadAccount();StartRosterWatch();
                }
            }catch(Exception ex){Error("LOGIN",ex);}finally{busyAuth=false;Buttons();}
        }
        private void ResetAccountView(){
            StopRosterWatch();ready=false;readyAt=DateTime.MinValue;lastReadinessAttempt=DateTime.MinValue;historyPath="";jobs.Clear();people.Clear();kickedGenerations.Clear();recoveryOrder.Clear();recoverySequence=0;
            history.Rows.Clear();roster.Rows.Clear();
        }
        private void LoadAccount(){
            var session=api.Session;
            if(session==null)return;
            // Clear prior account data before any fallible DPAPI read.
            // Do not enable submit until the new account history is loaded.
            ResetAccountView();
            var nextPath="history-"+LocalState.AccountPath(session.UserId)+".dpapi";
            jobs.AddRange(LocalState.Load<List<Job>>(nextPath)??new List<Job>());
            historyPath=nextPath;RenderHistory();RenderRoster();
        }
        private void Persist(){if(historyPath!="")LocalState.Save(historyPath,jobs);}
        private void RenderHistory(){history.Rows.Clear();if(api.Session==null)return;foreach(var j in jobs.Where(x=>DateTimeOffset.FromUnixTimeMilliseconds(x.SentAt).ToOffset(TimeSpan.FromHours(7)).Date==historyDay.Value.Date).OrderByDescending(x=>x.SentAt)){
            int i=history.Rows.Add(DateTimeOffset.FromUnixTimeMilliseconds(j.SentAt).ToOffset(TimeSpan.FromHours(7)).ToString("dd/MM HH:mm:ss"),j.Suffix,j.State,j.Result,j.Picklist,j.Agent);history.Rows[i].Tag=j;
        }}
        private static string RosterKey(Dictionary<string,object> row){
            if(row==null)return "";
            return LocalState.Get(row,"row_kind")+"|"+LocalState.Get(row,"user_id")+"|"+LocalState.Get(row,"generation")+"|"+LocalState.Get(row,"display_name")+"|"+LocalState.Get(row,"employee_code");
        }
        private void RenderRoster(){
            var selected=RosterKey(roster.CurrentRow?.Tag as Dictionary<string,object>);
            var scroll=roster.FirstDisplayedScrollingRowIndex;var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();roster.SuspendLayout();
            try{roster.Rows.Clear();if(api.Session==null)return;var q=search.Text.Trim();foreach(var p in people){
            var kind=LocalState.Get(p,"row_kind");
            if(kind=="PICKER"&&kickedGenerations.TryGetValue(LocalState.Get(p,"user_id"),out var removed)&&
                long.TryParse(LocalState.Get(p,"generation"),out var observed)&&observed<=removed)continue;
            var kinds=new[]{"","PICKER","STABLE","LITE","WEB","ANDROID_OTHER"};
            var labels=new[]{"","PDA Picker","Agent Stable","Agent Lite","Web","PDA khác"};
            var ki=Array.IndexOf(kinds,kind);if(ki<1||rosterFilter.SelectedIndex>0&&rosterFilter.SelectedIndex!=ki)continue;
            string[] row={"employee_code","display_name","contractor_name","app_version","login_at","device_seen_at"};
            var values=new[]{labels[ki]+" • "+LocalState.Get(p,"role")}.Concat(row.Select(k=>LocalState.Get(p,k))).ToArray();
            if(q.Length==0||values.Any(x=>x.IndexOf(q,StringComparison.CurrentCultureIgnoreCase)>=0)){
                var contact=kind=="PICKER"?(ContactActive(p,now)?(LocalState.Get(p,"call_owned")=="True"?"Đang gọi":"Agent khác đang gọi"):ContactUntil(p)>now?"Đang khóa gọi":"PDA sẵn sàng"):
                    LocalState.Get(p,"connection_status")=="SOCKET_CONNECTED"?"Có WebSocket • chỉ xem":"Phiên ghi nhận • chỉ xem";
                var index=roster.Rows.Add(values.Concat(new[]{contact}).ToArray());roster.Rows[index].Tag=p;
            }
        }
            if(selected!=""){
                roster.CurrentCell=null;
                foreach(DataGridViewRow row in roster.Rows)if(RosterKey(row.Tag as Dictionary<string,object>)==selected){roster.CurrentCell=row.Cells[0];break;}
            }
            if(scroll>=0&&scroll<roster.Rows.Count)roster.FirstDisplayedScrollingRowIndex=scroll;
            }finally{roster.ResumeLayout();Buttons();ScheduleContactExpiry();}
        }
        private void StopRosterWatch(){contactExpiryTimer.Stop();var old=rosterWatch;rosterWatch=null;rosterDirty=false;recoverOnConnect=false;rosterEpoch++;rosterParityTimer.Stop();lastRosterSnapshot=DateTime.MinValue;if(old!=null)old.Cancel();}
        private void StartRosterWatch(){
            StopRosterWatch();var instance=api.Session?.Instance;if(instance==null)return;
            var watch=CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);rosterWatch=watch;
            _=RunRosterWatch(instance,watch);UpdateParityTimer();
        }
        private async Task RunRosterWatch(string instance,CancellationTokenSource watch){
            var ct=watch.Token;var delay=5;
            try{
                while(!ct.IsCancellationRequested&&api.Session?.Instance==instance){
                    try{
                        bool first=true;
                        await api.RosterEvents(()=>{if(!ct.IsCancellationRequested&&api.Session?.Instance==instance){
                            if(first){first=false;recoverOnConnect=true;rosterEpoch++;}
                            delay=5;rosterDirty=true;Buttons();
                        }return Task.CompletedTask;},ct);
                    }catch(OperationCanceledException){if(ct.IsCancellationRequested)break;}
                    catch(Exception ex){if(ct.IsCancellationRequested)break;LocalState.Log("ROSTER_STREAM",ex.GetType().Name);}
                    if(ct.IsCancellationRequested||IsDisposed||closing||api.Session?.Instance!=instance)break;
                    rosterEpoch++;rosterDirty=false;recoverOnConnect=false;ready=false;readyAt=DateTime.MinValue;people.Clear();RenderRoster();status.Text="Mất đồng bộ PDA · đang kết nối lại";
                    // Reconnect the invalidation stream, never poll the roster while idle.
                    await Task.Delay(TimeSpan.FromSeconds(delay),ct);delay=Math.Min(delay*2,60);
                }
            }catch(OperationCanceledException){}finally{if(rosterWatch==watch)rosterWatch=null;watch.Dispose();}
        }
        private async Task RefreshState(){
            var ownsBusy=!busyRoster;
            if(ownsBusy){busyRoster=true;Buttons();}
            try{
                var instance=api.Session?.Instance;var epoch=rosterEpoch;
                var rosterResult=await api.Relay("roster");
                if(instance==null||api.Session?.Instance!=instance||epoch!=rosterEpoch)return;
                if(LocalState.Get(rosterResult,"status")!="OK")throw new ApiException(0,"ROSTER_UNAVAILABLE");
                ready=rosterResult.TryGetValue("ready",out var v)&&v is bool b&&b;readyAt=DateTime.UtcNow;
                status.Text=(ready?"Kết nối • PRIMARY sẵn sàng":"PRIMARY chưa sẵn sàng")+
                    (LocalState.Get(rosterResult,"roster_partial")=="True"?" • Roster thiếu nguồn":"");
                people=((System.Collections.IEnumerable)rosterResult["rows"]).Cast<object>().Select(LocalState.Map).Where(x=>x!=null).ToList();lastRosterSnapshot=DateTime.UtcNow;RenderRoster();
            }catch{ready=false;readyAt=DateTime.MinValue;people.Clear();RenderRoster();throw;}
            finally{if(ownsBusy){busyRoster=false;Buttons();}}
        }
        private static string ActionId()=>"lite-act-"+DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+"-"+Guid.NewGuid().ToString("N");
        private async Task RosterAction(string kind){
            var target=SelectedPicker;if(target==null||api.Session==null||busyRoster||busyAuth||busyUpdate)return;
            var instance=api.Session.Instance;var epoch=rosterEpoch;
            if(!long.TryParse(LocalState.Get(target,"generation"),out var generation)||generation<=0){status.Text="Phiên Picker không hợp lệ; làm mới.";return;}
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
            var user=LocalState.Get(target,"user_id");
            var current=people.FirstOrDefault(p=>SamePickerSession(target,p));
            if(epoch!=rosterEpoch||current==null||
                (kickedGenerations.TryGetValue(user,out var removed)&&generation<=removed)||
                !ContactActionCurrent(kind,target,current,DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())){
                status.Text="Phiên PDA hoặc trạng thái liên hệ đã thay đổi; chọn lại.";return;
            }
            target=current;
            busyRoster=true;Buttons();try{
                var id=ActionId();Dictionary<string,object> response;
                if(kind=="kick")response=await api.Relay("kick",new{user_id=user,generation,request_id=id});
                else response=await api.Relay("contact",new{user_id=user,generation,request_id=id,kind,message,call_id=LocalState.Get(target,"call_id")});
                var outcome=LocalState.Get(response,"status");
                if(kind=="kick"&&(outcome=="OK"||outcome=="SIGNAL_PENDING")){
                    if(!long.TryParse(LocalState.Get(response,"revoked_generation"),out var revoked)||revoked!=generation+1)throw new ApiException(0,"KICK_RECEIPT_INVALID");
                    if(!kickedGenerations.TryGetValue(user,out var prior)||generation>prior)kickedGenerations[user]=generation;
                    people.RemoveAll(p=>LocalState.Get(p,"user_id")==user&&LocalState.Get(p,"generation")==generation.ToString(CultureInfo.InvariantCulture));
                    RenderRoster();
                    var notice=outcome=="OK"?"Đã Kích User · PDA được yêu cầu đăng nhập lại":"Phiên đã thu hồi · tín hiệu PDA chưa xác nhận";
                    if(outcome!="OK")LocalState.Log("KICK","SIGNAL_PENDING");
                    try{await RefreshState();}catch(Exception ex){LocalState.Log("KICK_REFRESH",ex.GetType().Name);}
                    status.Text=notice;return;
                }
                if(outcome!="OK")throw new ApiException(0,"ROSTER_"+outcome);
                await RefreshState();status.Text="Thao tác thành công";
            }catch(Exception e){Error("ROSTER_ACTION",e);}finally{busyRoster=false;Buttons();}
        }
        private bool CanInput()=>api.Session!=null&&!busyAuth&&!busyUpdate&&historyPath!=""&&active.Count<8;
        private async Task<bool> ReadinessCore(string instance){
            lastReadinessAttempt=DateTime.UtcNow;
            try{
                var result=await api.Relay("readiness");
                if(api.Session?.Instance!=instance)return false;
                ready=LocalState.Get(result,"status")=="OK"&&LocalState.Get(result,"ready")=="True";readyAt=DateTime.UtcNow;
                status.Text=ready?"PRIMARY sẵn sàng":"PRIMARY chưa sẵn sàng · chưa gửi Picklist";
                return ready;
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
            var instance=api.Session.Instance;
            admittingSubmit=true;Buttons();
            try{
                if(!await CheckReadiness()||!CanInput()||api.Session?.Instance!=instance||input.Text.Trim()!=suffix)return;
            }finally{admittingSubmit=false;Buttons();}
            var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var job=new Job{Id="lite-"+now+"-"+Guid.NewGuid().ToString("N"),Suffix=suffix,Instance=api.Session.Instance,State="SENDING",SentAt=now};
            jobs.Add(job);active.Add(job.Id);input.Clear();Buttons();RenderHistory();
            try{
                Persist(); // Durable local identity before any network mutation.
                var map=await api.Relay("submit",new{request_id=job.Id,suffix=job.Suffix});Apply(job,map);
                if(job.State=="NOT_READY"&&api.Session?.Instance==job.Instance&&input.Text.Length==0){
                    input.Text=job.Suffix;status.Text="PRIMARY chưa sẵn sàng · chưa gửi Picklist";
                }
                if(job.State=="PENDING")await Observe(job);
            }catch(Exception ex){job.State="UNKNOWN";Error("SUBMIT",ex);}finally{active.Remove(job.Id);Persist();RenderHistory();Buttons();}
        }
        private void Apply(Job j,Dictionary<string,object> map){
            var state=LocalState.Get(map,"status");
            if(state=="ACK"){j.State="ACK";j.Result=LocalState.Get(map,"lookup_status");j.Picklist=LocalState.Get(map,"resolved_picklist_code");j.Agent=LocalState.Get(map,"agent_login_name");}
            else if(state=="NOT_FOUND"){j.State="UNKNOWN";j.Result="NOT_FOUND";}
            else if(state=="SESSION_REPLACED"){j.State="UNKNOWN";j.Result=state;ready=false;}
            else{j.State=string.IsNullOrEmpty(state)?"UNKNOWN":state;j.Result=LocalState.Get(map,"reason");if(state=="NOT_READY")ready=false;}
            Persist();RenderHistory();
        }
        private async Task Observe(Job j){
            using(var ct=CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token)){
                ct.CancelAfter(TimeSpan.FromMinutes(5));
                try{
                    await listener.Watch(j.Id,await api.Token(),ct.Token);
                    Apply(j,await api.Relay("result/"+j.Id));
                }catch(Exception ex){
                    j.State="UNKNOWN";j.Result="Cần tra cứu lại";LocalState.Log("LISTEN",ex.GetType().Name);
                    // One same-ID read on stream loss/timeout; never a new submit.
                    // Further automatic recovery on authenticated roster reconnect or the existing stale-roster parity sample.
                    if(!closing&&!lifetime.IsCancellationRequested&&api.Session?.Instance==j.Instance){
                        try{Apply(j,await api.Relay("result/"+j.Id));}catch(Exception err){Error("RESULT_RECOVERY",err);}
                    }
                }
            }
        }
        private static bool CanRecover(Job j,string instance,HashSet<string> inFlight){
            return j!=null&&instance!=null&&j.Instance==instance&&!string.IsNullOrEmpty(j.Id)&&
                (j.State=="SENDING"||j.State=="PENDING"||j.State=="UNKNOWN")&&!inFlight.Contains(j.Id);
        }
        private static Job[] RecoveryBatch(IEnumerable<Job> source,string instance,HashSet<string> inFlight,Dictionary<string,long> order){
            return source.Where(j=>CanRecover(j,instance,inFlight)).OrderBy(j=>order.TryGetValue(j.Id,out var previous)?previous:0)
                .ThenBy(j=>j.SentAt).Take(Math.Max(0,8-inFlight.Count)).ToArray();
        }
        private async Task Recover(Job j){
            var instance=api.Session?.Instance;
            if(active.Count>=8||!CanRecover(j,instance,active)||!active.Add(j.Id))return;
            recoveryOrder[j.Id]=++recoverySequence;
            Buttons();try{Apply(j,await api.Relay("result/"+j.Id));if(j.State=="PENDING"&&api.Session?.Instance==instance)await Observe(j);}
            finally{active.Remove(j.Id);Persist();RenderHistory();Buttons();}
        }
        private async Task RecoverAll(){
            var instance=api.Session?.Instance;if(instance==null)return;
            var batch=RecoveryBatch(jobs,instance,active,recoveryOrder);
            await Task.WhenAll(batch.Select(j=>Safe(()=>Recover(j))));
        }
        private async Task EndSession(){
            if(api.Session==null||active.Count!=0||busyAuth||busyRoster||busyUpdate)return;
            var session=api.Session;
            using(var dialog=new AgentPasswordVerificationDialog(session.Username,"Đăng xuất Agent Lite","Nhập mật khẩu hoặc OTP hiện tại.","Đăng xuất")){
                if(dialog.ShowDialog(this)!=DialogResult.OK)return;
                if(api.Session?.Instance!=session.Instance||active.Count!=0||busyAuth||busyRoster||busyUpdate)return;
                busyAuth=true;Buttons();
                try{await Safe(async()=>{await api.Logout(dialog.PasswordValue);ResetAccountView();status.Text="Đã đăng xuất";});}
                finally{busyAuth=false;Buttons();}
            }
        }
        private static bool SamePickerSession(Dictionary<string,object> prior,Dictionary<string,object> current){
            var user=LocalState.Get(prior,"user_id");var generation=LocalState.Get(prior,"generation");
            return user!=""&&generation!=""&&LocalState.Get(current,"row_kind")=="PICKER"&&
                LocalState.Get(current,"can_manage")=="True"&&LocalState.Get(current,"user_id")==user&&LocalState.Get(current,"generation")==generation;
        }
        private static bool ContactActionCurrent(string kind,Dictionary<string,object> prior,Dictionary<string,object> current,long now){
            if(kind=="call")return ContactUntil(current)<=now;
            if(kind=="end")return ContactActive(current,now)&&LocalState.Get(current,"call_owned")=="True"&&
                LocalState.Get(prior,"call_id")!=""&&LocalState.Get(current,"call_id")==LocalState.Get(prior,"call_id");
            return kind=="chat"||kind=="kick";
        }
        internal static bool RecoveryAndActionSelfTest(){
            var pending=Enumerable.Range(1,12).Select(i=>new Job{Id=i.ToString(),Instance="a",State="UNKNOWN",SentAt=i}).ToList();
            pending.Add(new Job{Id="other",Instance="b",State="UNKNOWN"});pending.Add(new Job{Id="terminal",Instance="a",State="NOT_READY"});
            var inFlight=new HashSet<string>{"1","2","3","4","5","6","7"};var order=new Dictionary<string,long>{{"8",1}};
            var batch=RecoveryBatch(pending,"a",inFlight,order);
            if(batch.Length!=1||batch[0].Id!="9")return false;
            inFlight.Add("9");if(RecoveryBatch(pending,"a",inFlight,order).Length!=0)return false;
            inFlight.Clear();if(RecoveryBatch(pending,"a",inFlight,order).Length!=8||
                CanRecover(pending.Last(),"a",inFlight)||CanRecover(pending[pending.Count-2],"a",inFlight))return false;
            var row=new Dictionary<string,object>{{"row_kind","PICKER"},{"can_manage",true},{"user_id","p"},{"generation",1L},{"call_id","c"},{"lock_until_ms",60000L},{"call_active",true},{"call_owned",true}};
            var next=new Dictionary<string,object>(row);
            if(!SamePickerSession(row,next)||!ContactActionCurrent("end",row,next,59999)||ContactActionCurrent("call",row,next,59999))return false;
            next["call_id"]="different";if(ContactActionCurrent("end",row,next,59999))return false;
            next["generation"]=2L;if(SamePickerSession(row,next))return false;
            return ContactActionCurrent("call",row,row,60000)&&!ContactActionCurrent("end",row,row,60000);
        }
        internal static bool ContactExpirySelfTest(){
            var row=new Dictionary<string,object>{{"lock_until_ms",60000L},{"call_active",true},{"call_owned",true}};
            if(!ContactActive(row,59999)||ContactActive(row,60000)||ContactUntil(row)!=60000L)return false;
            row["call_active"]=false;
            return !ContactActive(row,59999)&&ContactUntil(row)>59999&&ContactUntil(row)<=60000&&ContactUntil(null)==0;
        }
        internal bool AlignedControlsSelfTest(){
            using(var probe=new FlowLayoutPanel{Width=600,Height=80,WrapContents=false}){
                var label=new Label{Text="Test",AutoSize=true};var text=new TextBox{Width=150};var button=new Button{Text="Test",Height=36};
                Add(probe,label,text,button);probe.CreateControl();probe.PerformLayout();
                var centers=probe.Controls.Cast<Control>().Select(c=>c.Top*2+c.Height).ToArray();
                if(centers.Max()-centers.Min()>2)return false;
            }
            return alignedBars.Count==4&&alignedBars.All(bar=>bar.Controls.Cast<Control>().All(c=>c.Anchor==AnchorStyles.None&&c.Margin.Top==c.Margin.Bottom))&&
                roster.DefaultCellStyle.Alignment==DataGridViewContentAlignment.MiddleLeft&&history.DefaultCellStyle.Alignment==DataGridViewContentAlignment.MiddleLeft;
        }
        internal bool RevokedViewSelfTest(){
            if(api.Session!=null)return false;
            jobs.Add(new Job{Id="synthetic",SentAt=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()});
            people.Add(new Dictionary<string,object>{{"display_name","synthetic"}});
            history.Rows.Add("synthetic");roster.Rows.Add("synthetic");
            ready=true;Buttons();RenderHistory();RenderRoster();
            if(history.Rows.Count!=0||roster.Rows.Count!=0||ready||submit.Enabled||call.Enabled||kick.Enabled||jobs.Count!=1)return false;
            historyPath="synthetic-history";history.Rows.Add("synthetic");roster.Rows.Add("synthetic");
            ResetAccountView();
            return history.Rows.Count==0&&roster.Rows.Count==0&&jobs.Count==0&&people.Count==0&&historyPath=="";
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
        protected override void OnFormClosed(FormClosedEventArgs e){closing=true;StopRosterWatch();rosterParityTimer.Dispose();contactExpiryTimer.Dispose();lifetime.Cancel();tray.Visible=false;tray.Dispose();listener.Dispose();api.Dispose();lifetime.Dispose();base.OnFormClosed(e);}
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
                using(var form=new MainForm()){if(!form.Text.Contains("Lite")||!form.AlignedControlsSelfTest()||!MainForm.ContactExpirySelfTest()||!MainForm.RecoveryAndActionSelfTest()||!form.RevokedViewSelfTest())return 4;}
                if(!LiteApi.IsRevoked(new ApiException(401,"SESSION_REPLACED"))||
                    !LiteApi.IsRevoked(new ApiException(409,"LITE_SESSION_REPLACED"))||
                    !LiteApi.IsRevoked(new ApiException(403,"LITE_OPERATOR_REQUIRED"))||
                    LiteApi.IsRevoked(new ApiException(403,"CURRENT_PASSWORD_INVALID"))||
                    LiteApi.IsRevoked(new ApiException(401,"INVALID_AUTH_TOKEN")))return 7;
                if(!LiteApi.MatchesSession(new LiteSession{Instance="a"},"a")||
                    LiteApi.MatchesSession(new LiteSession{Instance="b"},"a")||
                    LiteApi.MatchesSession(null,"a")||LiteApi.MatchesSession(new LiteSession{Instance=""},""))return 8;
                if(!LiteUpdater.SelfTest())return 6;
                // Load the real embedded native gRPC runtime without contacting a provider.
                ResultListener.PrepareGrpcNative();
                var channel=new Channel("127.0.0.1",1,ChannelCredentials.Insecure);
                channel.ShutdownAsync().GetAwaiter().GetResult();
                return 0;
            }catch(Exception ex){LocalState.Log("SELF_TEST",ex.GetType().Name);return 5;}
        }
    }
}
