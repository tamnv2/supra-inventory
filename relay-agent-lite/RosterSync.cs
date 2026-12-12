using System;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Grpc.Core;

namespace SupraAgentLite {
    internal sealed partial class MainForm {
        private CancellationTokenSource rosterCts;
        private System.Windows.Forms.Timer rosterFallback,rosterDebounce;
        private bool rosterDirty,rosterConnected;
        private DateTime lastRosterUtc=DateTime.MinValue;
        private string rosterSignature="";
        private readonly Label syncStatus=new Label{AutoSize=true,Text="Chưa kết nối"};
        private void InitializeRosterSync(){
            // Same bounded full-roster reconciliation cadence as main Agent.
            // While hidden no periodic provider read; events mark the view dirty.
            rosterFallback=new System.Windows.Forms.Timer{Interval=300000};
            rosterFallback.Tick+=(s,e)=>{if(Visible)QueueRosterRefresh();};
            rosterDebounce=new System.Windows.Forms.Timer{Interval=1200};
            rosterDebounce.Tick+=async(s,e)=>{
                rosterDebounce.Stop();
                if(!rosterDirty||api.Session==null||!Visible||busyAuth||busyRoster||busyUpdate||closing)return;
                rosterDirty=false;await Safe(RefreshState);
            };
            VisibleChanged+=(s,e)=>{
                if(Visible&&api.Session!=null){
                    if(DateTime.UtcNow-lastRosterUtc>=TimeSpan.FromMinutes(5))rosterDirty=true;
                    ScheduleRosterRefresh();
                }
            };
        }
        private void StartRosterSync(){
            if(rosterCts!=null||api.Session==null||closing)return;
            rosterCts=CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
            rosterFallback.Start();var instance=api.Session.Instance;
            _=RosterLoop(instance,rosterCts.Token);
        }
        private void StopRosterSync(){
            rosterFallback?.Stop();rosterDebounce?.Stop();contactExpiryTimer.Stop();
            var old=rosterCts;rosterCts=null;if(old!=null){old.Cancel();old.Dispose();}
            rosterDirty=false;rosterConnected=false;lastRosterUtc=DateTime.MinValue;UpdateRosterStatus();
        }
        private void QueueRosterRefresh(){rosterDirty=true;ScheduleRosterRefresh();}
        // Read-only, coalesced reconciliation after an ambiguous roster action.
        // No Kick replay, no periodic retries; the normal session/visibility gates apply.
        private void InvalidateRosterAndQueueRefresh(){InvalidateRoster();QueueRosterRefresh();}
        private void ScheduleRosterRefresh(){
            if(rosterDirty&&rosterDebounce!=null&&api.Session!=null&&Visible&&!busyAuth&&!busyRoster&&!busyUpdate&&!closing&&!rosterDebounce.Enabled)
                rosterDebounce.Start();
        }
        private void UpdateRosterStatus(){
            if(IsDisposed)return;
            syncStatus.Text=api.Session==null?"Chưa kết nối":rosterConnected?"Picker realtime · Đối soát 5 phút":"Đối soát khi mở · 5 phút";
        }
        private void RosterUi(string instance,CancellationToken ct,Action action,bool allowRevoked=false){
            if(ct.IsCancellationRequested||IsDisposed||!IsHandleCreated)return;
            try{BeginInvoke(new Action(()=>{
                if(ct.IsCancellationRequested||closing||rosterCts==null||rosterCts.Token!=ct)return;
                var current=api.Session?.Instance;
                if(current==instance||(allowRevoked&&current==null))action();
            }));}
            catch(InvalidOperationException){}
        }
        internal static bool RosterPermissionDenied(Exception ex){
            return DirectInternetPolicy.IsDenied(ex)||
                (ex is ApiException a&&a.Message=="ROSTER_LISTENER_DENIED")||
                (ex is RpcException rpc&&(rpc.StatusCode==StatusCode.PermissionDenied||rpc.StatusCode==StatusCode.Unauthenticated));
        }
        internal static int RosterRetryDelay(int delay,bool reachedCurrent,bool denied){
            return denied?300000:reachedCurrent?2000:Math.Min(60000,Math.Max(2000,delay));
        }
        private async Task RosterLoop(string instance,CancellationToken ct){
            int delay=2000;
            while(!ct.IsCancellationRequested&&api.Session?.Instance==instance){
                int reachedCurrent=0;bool denied=false;
                try{
                    var token=await api.Token();
                    using(var stream=CancellationTokenSource.CreateLinkedTokenSource(ct)){
                        // Renew scoped credentials at bounded stream lifetime; not a roster poll.
                        stream.CancelAfter(TimeSpan.FromMinutes(50));
                        await listener.WatchRoster(token,
                            ()=>RosterUi(instance,ct,QueueRosterRefresh),
                            ()=>{Interlocked.Exchange(ref reachedCurrent,1);RosterUi(instance,ct,()=>{rosterConnected=true;UpdateRosterStatus();});},stream.Token);
                    }
                }catch(OperationCanceledException){if(ct.IsCancellationRequested)break;}
                catch(Exception ex){
                    if(ct.IsCancellationRequested)break;
                    LocalState.Log("ROSTER_LISTEN",ex is ApiException a?a.Message:ex.GetType().Name);
                    // Rule denial is not a reason for a rapid retry loop.
                    denied=RosterPermissionDenied(ex);
                }
                if(ct.IsCancellationRequested)break;
                if(api.Session==null){
                    // A renewal denial can clear the session on a background
                    // continuation. Update the old UI even when hidden, but
                    // never let a late callback clear a replacement session.
                    RosterUi(instance,ct,()=>{
                        status.Text="Phiên Agent Lite đã hết hiệu lực.";
                        Buttons();
                    },true);
                    break;
                }
                RosterUi(instance,ct,()=>{
                    // A transient failure before CURRENT is not an authoritative roster change.
                    // Reconcile a lost live stream once; avoid extra reads on every failed reconnect.
                    var reconcile=rosterConnected||denied;
                    rosterConnected=false;
                    if(reconcile)InvalidateRosterAndQueueRefresh();
                    UpdateRosterStatus();
                });
                var wait=RosterRetryDelay(delay,Volatile.Read(ref reachedCurrent)!=0,denied);
                try{await Task.Delay(wait,ct);}catch(OperationCanceledException){break;}
                delay=Math.Min(60000,wait*2);
            }
        }
    }
}
