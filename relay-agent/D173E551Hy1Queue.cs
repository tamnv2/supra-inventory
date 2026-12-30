using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;

namespace SupraInventoryRelayAgent
{
    internal sealed partial class AgentForm
    {
        // Only full PL keys are proof of success. A short suffix is never proof.
        readonly Dictionary<string,DateTime> _apiDone = new Dictionary<string,DateTime>();
        readonly HashSet<string> _apiUncertain = new HashSet<string>();
        readonly Hy1AttemptWindow _apiAttempts = new Hy1AttemptWindow();
        readonly Dictionary<string,long> _apiUnknownRequests = new Dictionary<string,long>(StringComparer.Ordinal);

        bool ApiCurrent(Hy1PicklistClient client)
        {
            return client!=null && ReferenceEquals(client,_hy1) && ApiReady();
        }

        // A transport error never invalidates the operator's authenticated session.
        void ApiNotice(string stage,Exception error)
        {
            Log("HY1_FAILURE stage="+stage+" "+Hy1SessionRecovery.Diagnostic(error));
            SetApiWarning(Hy1PicklistClient.Describe(error));
        }

        bool ApiUnknownAckSafe()
        {
            var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var transport=_d169LiveConfirmTransport;
            foreach (var pair in _apiUnknownRequests.ToArray())
                if (now-pair.Value>=35000 || (transport!=null && transport.IsRecentTerminalRequest(pair.Key)))
                    _apiUnknownRequests.Remove(pair.Key);
            return _apiUnknownRequests.Count==0;
        }

        bool ApiUncertainCode(string code)
        {
            if (!IsHy1Operator()) return false;
            lock(_apiLane) return _apiUncertain.Contains(code);
        }

        void TryApiFallback(Hy1PicklistClient client)
        {
            if (!ApiCurrent(client) || !client.Recovery.Expired) return;
            if (!ApiUnknownAckSafe())
            {
                SetApiWarning("API HY1 hết phiên · Đang chốt kết quả xác nhận trước khi chuyển Website.");
                return;
            }
            // Keep the current readiness/role until the existing local WebView is
            // checked. No new WMS session is captured and no POST is replayed.
            try { EnsureD128BrowserReadyPath(true); RefreshSupraBrowserStatus(); }
            catch (Exception error) { _supraBrowserReady=false; Log("HY1_LOCAL_WEB_PROBE result=UNAVAILABLE type="+error.GetType().Name); }
            if (!ApiCurrent(client)) return;
            var localReady=HasReadyLocalConfirmBrowser();
            E278AlertApiExpiry(localReady);
            if (Interlocked.CompareExchange(ref _hy1,null,client)!=client) return;
            client.Dispose();
            _apiMode=false;
            Interlocked.Increment(ref _apiEpoch);
            _apiMessage="API HY1 hết phiên · Đã chuyển Website.";
            SetApiWarning("");
            Log("HY1_SESSION_EXPIRED fallback="+(localReady ? "LOCAL_WEBSITE" : E278HasReadyStandby() ? "HA_STANDBY" : "NO_READY_AGENT"));
            ApiChanged();
            Ui(()=>{ RenderApi(); ActivateEmbeddedWmsTab(); ReconcileOperationalReadiness(); });
        }

        bool ApiCheckAuth(Hy1PicklistClient client,Func<int> remaining)
        {
            if (!ApiCurrent(client)) return false;
            if (!client.Recovery.Suspected) return true;
            if (!client.Recovery.Expired)
            {
                var budget=Hy1SessionRecovery.RequestTimeout(remaining,8000);
                if (budget<1000 || !client.Recovery.CanProbe(DateTimeOffset.UtcNow)) return false;
                try
                {
                    if (!client.Recovery.Probe(()=>client.Validate(budget)))
                    {
                        Log("HY1_AUTH_RECHECK result=VALID");
                        SetApiWarning("");
                        return true;
                    }
                }
                catch(Exception error)
                {
                    client.Recovery.DelayProbe(DateTimeOffset.UtcNow);
                    ApiNotice("AUTH_RECHECK",error);
                    return false;
                }
                Log("HY1_AUTH_RECHECK result=EXPIRED http=401");
            }
            TryApiFallback(client);
            return false;
        }

        void ApiFailure(Hy1PicklistClient client,Exception error,string stage,Func<int> remaining)
        {
            ApiNotice(stage,error);
            if (!ApiCurrent(client)) return;
            client.Recovery.Observe(error);
            if (client.Recovery.Suspected) ApiCheckAuth(client,remaining);
        }

        static int ApiBudget(FirestoreConfirmationWorkItem work,bool terminal=false)
        {
            long limit=work.RecoveryAuthorized ? (terminal ? 33000L : 28000L) : (terminal ? 18000L : 11000L);
            return (int)Math.Max(0L,limit-D160RequestAgeMs(work));
        }

        void PruneApiDone()
        {
            var now=DateTime.UtcNow;
            foreach (var key in _apiDone.Where(x=>x.Value<=now).Select(x=>x.Key).ToArray()) _apiDone.Remove(key);
        }

        bool ApiDone(string code)
        {
            PruneApiDone();
            return _apiDone.ContainsKey(code);
        }

        List<string> ApiCodes(Hy1PicklistClient client,Func<bool> current,IEnumerable<string> terms,Func<int> remaining=null)
        {
            PruneApiDone();
            bool retried=false;
            List<string> Read(bool refresh)
            {
                try { return client.Lookup(current,refresh,remaining); }
                catch(Exception error) when (!retried && Hy1SessionRecovery.RetryRead(error) &&
                    current() && Hy1SessionRecovery.RequestTimeout(remaining)>=2000)
                {
                    retried=true;
                    Log("HY1_LOOKUP retry=1 "+Hy1SessionRecovery.Diagnostic(error));
                    Thread.Sleep(300);
                    return client.Lookup(current,true,remaining);
                }
            }
            var all=Read(false).Union(_apiDone.Keys).ToList();
            if (terms.Any(term=>Hy1PicklistClient.Matches(all,term).Count==0))
                all=Read(true).Union(_apiDone.Keys).ToList();
            SetApiWarning("");
            return all;
        }

        string ApiPost(Hy1PicklistClient client,string code,AgentSession actor,Func<bool> fresh,Func<int> remaining=null)
        {
            if (ApiDone(code)) return "ALREADY_CONFIRMED";
            if (_apiUncertain.Contains(code)) return "WMS_CONFIRM_RESPONSE_MISSING";
            var leader=_leaderCoordinator;
            var generation=leader==null ? "" : leader.Generation;
            if (string.IsNullOrEmpty(generation) || !ApiCurrent(client) || !FirestoreVpsReclaim.IsVps(actor) || !fresh() ||
                _leaderCoordinator==null || !_leaderCoordinator.VerifyPrimaryBeforeMutation(actor) ||
                !ApiCurrent(client) || !fresh()) return "PRIMARY_GENERATION_CHANGED";
            client.CheckCanSend();
            var budget=Hy1SessionRecovery.RequestTimeout(remaining,12000);
            if (budget<1000) return "REQUEST_EXPIRED";
            _apiUncertain.Add(code);
            string result;
            try { result=client.Confirm(code,()=>ApiCurrent(client) && fresh() &&
                ReferenceEquals(leader,_leaderCoordinator) && leader.IsLeader && leader.Generation==generation,budget); }
            catch (OperationCanceledException)
            {
                _apiUncertain.Remove(code);
                return fresh() ? "PRIMARY_GENERATION_CHANGED" : "REQUEST_EXPIRED";
            }
            if (result=="CONFIRMED") _apiDone[code]=DateTime.UtcNow.AddMinutes(2);
            _apiUncertain.Remove(code);
            return result;
        }

        FirestoreConfirmationOutcome ApiWork(FirestoreConfirmationWorkItem work, AgentSession actor, Action<string,FirestoreConfirmationOutcome> ack)
        {
            var watch=Stopwatch.StartNew();
            var client=_hy1;
            string code="";
            FirestoreConfirmationOutcome Result(string status,int matches=0)
            {
                return D160Outcome(work,status,"HY1_SERIAL","HY1_API",code,watch.ElapsedMilliseconds,matches);
            }
            FirestoreConfirmationOutcome Defer()
            {
                var outcome=Result("WMS_SESSION_REQUIRED");
                outcome.ShouldAck=!((!_apiMode && HasReadyLocalConfirmBrowser()) || E278HasReadyStandby());
                return outcome;
            }
            if (!ApiCurrent(client) || !FirestoreVpsReclaim.IsVps(actor)) return Defer();
            if (_apiUnknownRequests.ContainsKey(work.RequestId)) return Result("WMS_CONFIRM_RESPONSE_MISSING",1);
            var rate=_firestoreRateLimiter.Check(actor,work.RateIdentity,work.PickerUserId);
            if (rate.IsLocked) { var locked=Result("PICKER_LOCKED"); locked.Rate=rate; return locked; }
            if (!D160CanStartMutation(work)) return Result("REQUEST_EXPIRED");
            if (!ApiCheckAuth(client,()=>ApiBudget(work,true))) return !_apiMode ? Defer() :
                Result(client.Recovery.Expired ? "WMS_SESSION_REQUIRED" : "WMS_DATA_UNAVAILABLE");
            if (_apiAttempts.Seen(work.RateIdentity,"miss","",work.RequestId,DateTime.UtcNow))
            {
                var replay=Result("NOT_FOUND");
                replay.Rate=rate;
                return replay;
            }
            List<string> all;
            try { all=ApiCodes(client,()=>ApiCurrent(client) && D160CanStartMutation(work),new[]{work.Suffix},()=>ApiBudget(work)); }
            catch (OperationCanceledException) { return ApiCurrent(client) ? Result("REQUEST_EXPIRED") : Defer(); }
            catch (Exception error)
            {
                ApiFailure(client,error,"LOOKUP",()=>ApiBudget(work,true));
                return !_apiMode ? Defer() : Result(client.Recovery.Expired ? "WMS_SESSION_REQUIRED" : "WMS_DATA_UNAVAILABLE");
            }
            var matches=Hy1PicklistClient.Matches(all,work.Suffix);
            if (!ApiCurrent(client) || !D160CanStartMutation(work)) return Result("REQUEST_EXPIRED");
            if (matches.Count>0)
                rate=_firestoreRateLimiter.ResetApiMisses(actor,work.RateIdentity);
            if (rate.IsLocked) { var locked=Result("PICKER_LOCKED"); locked.Rate=rate; return locked; }
            if (matches.Count>1)
            {
                var ambiguous=Result("AMBIGUOUS_PICKLIST",matches.Count);
                ambiguous.Candidates.AddRange(matches.Take(20));
                return ambiguous;
            }
            if (matches.Count==0)
            {
                var now=DateTime.UtcNow;
                if (!_apiAttempts.Seen(work.RateIdentity,"miss","",work.RequestId,now))
                {
                    rate=_firestoreRateLimiter.RecordNotFound(actor,work.RateIdentity,work.PickerUserId,work.RequestId,3);
                    _apiAttempts.Note(work.RateIdentity,"miss","",work.RequestId,now);
                }
                var miss=Result(rate.IsLocked ? "PICKER_LOCKED" : "NOT_FOUND");
                miss.Rate=rate;
                return miss;
            }
            code=matches[0];
            var picker=work.RateIdentity;
            var at=DateTime.UtcNow;
            FirestoreConfirmationOutcome LockRepeat(string fallback)
            {
                var decision=_firestoreRateLimiter.RecordNotFound(actor,picker,work.PickerUserId,work.RequestId,3,true);
                var outcome=Result(decision.IsLocked ? "PICKER_LOCKED" : fallback,1);
                outcome.Rate=decision;
                return outcome;
            }
            if (ApiDone(code))
            {
                if (_apiAttempts.Seen(picker,"original",code,work.RequestId,at)) return Result("ALREADY_CONFIRMED",1);
                if (_apiAttempts.Note(picker,"done",code,work.RequestId,at)>=3)
                    return LockRepeat("ALREADY_CONFIRMED");
                return Result("ALREADY_CONFIRMED",1);
            }
            if (_apiUncertain.Contains(code)) return Result("WMS_CONFIRM_RESPONSE_MISSING",1);
            if (_apiAttempts.Seen(picker,"rejected",code,work.RequestId,at)) return Result("CONFIRM_REJECTED",1);
            // Two failures plus a third identical submission: block before sending a third POST.
            if (_apiAttempts.Count(picker,"rejected",code,at)>=2)
                return LockRepeat("CONFIRM_REJECTED");
            if (!D160CanStartMutation(work)) return Result("REQUEST_EXPIRED");
            string status;
            try { status=ApiPost(client,code,actor,()=>D160CanStartMutation(work),()=>ApiBudget(work,true)); }
            catch(Exception error)
            {
                if (!_apiUncertain.Contains(code))
                {
                    ApiFailure(client,error,"PRE_POST",()=>ApiBudget(work,true));
                    return !_apiMode ? Defer() : Result("WMS_DATA_UNAVAILABLE");
                }
                // Close this job before relinquishing PRIMARY. Never replay an indeterminate POST.
                _apiUnknownRequests[work.RequestId]=work.CreatedAtMs;
                var unknown=Result("WMS_CONFIRM_RESPONSE_MISSING",1);
                try { if (ack!=null) ack(work.RequestId,unknown); }
                catch { Log("HY1 uncertain ACK pending"); }
                ApiFailure(client,error,"POST_UNCERTAIN",()=>ApiBudget(work,true));
                return unknown;
            }
            if (status=="PRIMARY_GENERATION_CHANGED")
            {
                var stale=Result("WMS_SESSION_REQUIRED");
                stale.ShouldAck=false;
                return stale;
            }
            if (status=="CONFIRM_REJECTED")
                _apiAttempts.Note(picker,"rejected",code,work.RequestId,DateTime.UtcNow);
            if (status=="CONFIRMED")
            {
                _apiAttempts.Reset(picker,"rejected",code);
                // An ACK replay of the original successful request is not a repeated submission.
                _apiAttempts.Note(picker,"original",code,work.RequestId,DateTime.UtcNow);
                _apiAttempts.Reset(picker,"done",code);
                SetApiWarning("");
                E278ApiConfirmed();
            }
            return Result(status,1);
        }

        Dictionary<string,FirestoreConfirmationOutcome> ApiQueue(List<FirestoreConfirmationWorkItem> works,
            AgentSession actor,Action<string,FirestoreConfirmationOutcome> ack)
        {
            var results=new Dictionary<string,FirestoreConfirmationOutcome>(StringComparer.Ordinal);
            foreach (var work in works.OrderBy(x=>x.CreatedAtMs))
            {
                FirestoreConfirmationOutcome item;
                try { lock(_apiLane) item=ApiWork(work,actor,ack); }
                catch { item=D160Outcome(work,"CONFIRM_ERROR","HY1_SERIAL","HY1_API","",0,0); }
                results[work.RequestId]=item;
                if (item.ShouldAck && ack!=null)
                {
                    try { ack(work.RequestId,item); }
                    catch { Log("HY1 terminal ACK unavailable"); }
                }
                lock(_apiLane)
                {
                    ApiUnknownAckSafe();
                    var active=_hy1;
                    if (active!=null && active.Recovery.Expired) TryApiFallback(active);
                }
            }
            FinalizeD160Outcomes(works,results,0,null);
            return results;
        }

        SupraBrowserSearchResult ManualApiSearch(IEnumerable<string> terms)
        {
            lock(_apiLane)
            {
                var client=_hy1;
                if (!ApiCurrent(client)) throw new InvalidOperationException("Cần phiên HY1 hợp lệ.");
                if (!ApiCheckAuth(client,null)) throw new InvalidOperationException("API HY1 chưa sẵn sàng.");
                try
                {
                    var requested=terms.ToList();
                    var codes=ApiCodes(client,()=>ApiCurrent(client),requested);
                    var result=new SupraBrowserSearchResult { PicklistCodeCount=codes.Count };
                    foreach (var term in requested)
                    {
                        var hits=Hy1PicklistClient.Matches(codes,term);
                        result.Candidates[term]=hits;
                        if (hits.Count==0) result.MissingFragments.Add(term);
                        else if (hits.Count==1) result.Matches.Add(hits[0]);
                        else result.AmbiguousFragments.Add(term);
                    }
                    result.Result=result.AmbiguousFragments.Count>0 ? "AMBIGUOUS" :
                        result.Matches.Count>0 ? "FOUND" : "NOT_FOUND";
                    return result;
                }
                catch (Exception error) { ApiFailure(client,error,"MANUAL_LOOKUP",null); throw new InvalidOperationException("Không tra cứu được API HY1."); }
            }
        }

        string ManualApiConfirm(string code,AgentSession actor)
        {
            lock(_apiLane)
            {
                var client=_hy1;
                if (!ApiCurrent(client)) return "WMS_SESSION_REQUIRED";
                if (ApiDone(code)) return "ALREADY_CONFIRMED";
                if (!ApiCheckAuth(client,null)) return client.Recovery.Expired ? "WMS_SESSION_REQUIRED" : "WMS_DATA_UNAVAILABLE";
                try
                {
                    var codes=ApiCodes(client,()=>ApiCurrent(client),new[]{code.Substring(2)});
                    if (!codes.Contains(code)) return "NOT_FOUND";
                }
                catch (Exception error) { ApiFailure(client,error,"MANUAL_LOOKUP",null); return "WMS_DATA_UNAVAILABLE"; }
                try
                {
                    var result=ApiPost(client,code,actor,()=>ApiCurrent(client));
                    if (result=="CONFIRMED") E278ApiConfirmed();
                    return result;
                }
                catch (Exception error)
                {
                    ApiFailure(client,error,_apiUncertain.Contains(code) ? "MANUAL_POST_UNCERTAIN" : "MANUAL_PRE_POST",null);
                    return _apiUncertain.Contains(code) ? "WMS_CONFIRM_RESPONSE_MISSING" : "WMS_DATA_UNAVAILABLE";
                }
            }
        }
    }
}
