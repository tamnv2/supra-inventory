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

        bool ApiCurrent(Hy1PicklistClient client)
        {
            return client!=null && ReferenceEquals(client,_hy1) && ApiReady();
        }

        void ApiDown(Hy1PicklistClient client, Exception error=null)
        {
            if (client==null || Interlocked.CompareExchange(ref _hy1,null,client)!=client) return;
            client.Dispose();
            _apiMessage=error==null ? "HY1 POST · Chưa rõ kết quả. Kiểm tra WMS trước khi gửi lại." : Hy1PicklistClient.Describe(error);
            Log("HY1 unavailable; session discarded; HA refresh requested");
            ApiChanged();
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

        List<string> ApiCodes(Hy1PicklistClient client,Func<bool> current,IEnumerable<string> terms)
        {
            PruneApiDone();
            var all=client.Lookup(current).Union(_apiDone.Keys).ToList();
            if (terms.Any(term=>Hy1PicklistClient.Matches(all,term).Count==0))
                all=client.Lookup(current,true).Union(_apiDone.Keys).ToList();
            return all;
        }

        string ApiPost(Hy1PicklistClient client,string code,AgentSession actor,Func<bool> fresh)
        {
            if (ApiDone(code)) return "ALREADY_CONFIRMED";
            if (_apiUncertain.Contains(code)) return "WMS_CONFIRM_RESPONSE_MISSING";
            var leader=_leaderCoordinator;
            var generation=leader==null ? "" : leader.Generation;
            if (string.IsNullOrEmpty(generation) || !ApiCurrent(client) || !FirestoreVpsReclaim.IsVps(actor) || !fresh() ||
                _leaderCoordinator==null || !_leaderCoordinator.VerifyPrimaryBeforeMutation(actor) ||
                !ApiCurrent(client) || !fresh()) return "PRIMARY_GENERATION_CHANGED";
            _apiUncertain.Add(code);
            string result;
            try { result=client.Confirm(code,()=>ApiCurrent(client) && fresh() &&
                ReferenceEquals(leader,_leaderCoordinator) && leader.IsLeader && leader.Generation==generation); }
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
                outcome.ShouldAck=!E278HasReadyStandby();
                return outcome;
            }
            if (!ApiCurrent(client) || !FirestoreVpsReclaim.IsVps(actor)) return Defer();
            var rate=_firestoreRateLimiter.Check(actor,work.RateIdentity,work.PickerUserId);
            if (rate.IsLocked) { var locked=Result("PICKER_LOCKED"); locked.Rate=rate; return locked; }
            if (!D160CanStartMutation(work)) return Result("REQUEST_EXPIRED");
            if (_apiAttempts.Seen(work.RateIdentity,"miss","",work.RequestId,DateTime.UtcNow))
            {
                var replay=Result("NOT_FOUND");
                replay.Rate=rate;
                return replay;
            }
            List<string> all;
            try { all=ApiCodes(client,()=>ApiCurrent(client) && D160CanStartMutation(work),new[]{work.Suffix}); }
            catch (OperationCanceledException) { return ApiCurrent(client) ? Result("REQUEST_EXPIRED") : Defer(); }
            catch (System.IO.InvalidDataException) { return Result("WMS_DATA_UNAVAILABLE"); }
            catch (Exception error) { ApiDown(client,error); return Defer(); }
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
            try { status=ApiPost(client,code,actor,()=>D160CanStartMutation(work)); }
            catch
            {
                if (!_apiUncertain.Contains(code)) return Defer();
                // Close this job before relinquishing PRIMARY. Never replay an indeterminate POST.
                var unknown=Result("WMS_CONFIRM_RESPONSE_MISSING",1);
                try { if (ack!=null) ack(work.RequestId,unknown); }
                catch { Log("HY1 uncertain ACK pending"); }
                finally { ApiDown(client); }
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
                catch (System.IO.InvalidDataException) { throw new InvalidOperationException("Dữ liệu Picklist chưa khả dụng."); }
                catch (Exception error) { ApiDown(client,error); throw new InvalidOperationException("Không tra cứu được API HY1."); }
            }
        }

        string ManualApiConfirm(string code,AgentSession actor)
        {
            lock(_apiLane)
            {
                var client=_hy1;
                if (!ApiCurrent(client)) return "WMS_SESSION_REQUIRED";
                if (ApiDone(code)) return "ALREADY_CONFIRMED";
                try
                {
                    List<string> codes;
                    try { codes=ApiCodes(client,()=>ApiCurrent(client),new[]{code.Substring(2)}); }
                    catch (System.IO.InvalidDataException) { return "WMS_DATA_UNAVAILABLE"; }
                    if (!codes.Contains(code)) return "NOT_FOUND";
                    return ApiPost(client,code,actor,()=>ApiCurrent(client));
                }
                catch (Exception error) { ApiDown(client,error); return "WMS_CONFIRM_RESPONSE_MISSING"; }
            }
        }
    }
}
