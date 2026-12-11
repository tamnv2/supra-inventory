using System;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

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
            rosterFallback?.Stop();rosterDebounce?.Stop();
            var old=rosterCts;rosterCts=null;if(old!=null){old.Cancel();old.Dispose();}
            rosterDirty=false;rosterConnected=false;lastRosterUtc=DateTime.MinValue;UpdateRosterStatus();
        }
        private void QueueRosterRefresh(){rosterDirty=true;ScheduleRosterRefresh();}
        private void ScheduleRosterRefresh(){
            if(rosterDirty&&rosterDebounce!=null&&api.Session!=null&&Visible&&!busyAuth&&!busyRoster&&!busyUpdate&&!closing&&!rosterDebounce.Enabled)
                rosterDebounce.Start();
        }
        private void UpdateRosterStatus(){
            if(IsDisposed)return;
            syncStatus.Text=api.Session==null?"Chưa kết nối":rosterConnected?"Tự động cập nhật • Realtime":"Tự động cập nhật • định kỳ 5 phút";
        }
        private void RosterUi(string instance,CancellationToken ct,Action action){
            if(ct.IsCancellationRequested||IsDisposed||!IsHandleCreated)return;
            try{BeginInvoke(new Action(()=>{if(!ct.IsCancellationRequested&&api.Session?.Instance==instance&&!closing)action();}));}
            catch(InvalidOperationException){}
        }
        private async Task RosterLoop(string instance,CancellationToken ct){
            int delay=2000;
            while(!ct.IsCancellationRequested&&api.Session?.Instance==instance){
                try{
                    var token=await api.Token();
                    using(var stream=CancellationTokenSource.CreateLinkedTokenSource(ct)){
                        // Renew scoped credentials at bounded stream lifetime; not a roster poll.
                        stream.CancelAfter(TimeSpan.FromMinutes(50));
                        await listener.WatchRoster(token,
                            ()=>RosterUi(instance,ct,QueueRosterRefresh),
                            ()=>RosterUi(instance,ct,()=>{rosterConnected=true;UpdateRosterStatus();}),stream.Token);
                    }
                }catch(OperationCanceledException){if(ct.IsCancellationRequested)break;}
                catch(Exception ex){
                    if(ct.IsCancellationRequested)break;
                    LocalState.Log("ROSTER_LISTEN",ex is ApiException a?a.Message:ex.GetType().Name);
                    // Rule denial is not a reason for a rapid retry loop.
                    if(ex is ApiException ae&&ae.Message=="ROSTER_LISTENER_DENIED")delay=300000;
                }
                if(ct.IsCancellationRequested)break;
                RosterUi(instance,ct,()=>{rosterConnected=false;ready=false;UpdateRosterStatus();Buttons();QueueRosterRefresh();});
                try{await Task.Delay(delay,ct);}catch(OperationCanceledException){break;}
                delay=Math.Min(60000,Math.Max(2000,delay*2));
            }
        }
    }
}
