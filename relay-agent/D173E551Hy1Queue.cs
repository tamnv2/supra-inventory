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
        readonly Dictionary<Tuple<string,string>,List<Tuple<string,DateTime>>> _apiRepeats =
            new Dictionary<Tuple<string,string>,List<Tuple<string,DateTime>>>();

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


        bool ApiDone(string code)
        {
            var now=DateTime.UtcNow;
            foreach (var key in _apiDone.Where(x=>x.Value<=now).Select(x=>x.Key).ToArray()) _apiDone.Remove(key);
            return _apiDone.ContainsKey(code);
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

        bool ApiRepeat(FirestoreConfirmationWorkItem work)
        {
            var now=DateTime.UtcNow;
            foreach (var pair in _apiRepeats.ToArray())
            {
                pair.Value.RemoveAll(item=>item.Item2<=now);
                if (pair.Value.Count==0) _apiRepeats.Remove(pair.Key);
            }
            var key=Tuple.Create(work.RateIdentity,work.Suffix);
            List<Tuple<string,DateTime>> attempts;
            if (!_apiRepeats.TryGetValue(key,out attempts)) return false;
            return attempts.Count>=3 && attempts.All(x=>x.Item1!=work.RequestId);
        }

        void NoteRejected(FirestoreConfirmationWorkItem work)
        {
            var key=Tuple.Create(work.RateIdentity,work.Suffix);
            List<Tuple<string,DateTime>> attempts;
            if (!_apiRepeats.TryGetValue(key,out attempts))
                _apiRepeats[key]=attempts=new List<Tuple<string,DateTime>>();
            if (!attempts.Any(x=>x.Item1==work.RequestId))
                attempts.Add(Tuple.Create(work.RequestId,DateTime.UtcNow.AddMinutes(1)));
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
            List<string> all;
            try { all=client.Lookup(()=>ApiCurrent(client) && D160CanStartMutation(work)); }
            catch (OperationCanceledException) { return ApiCurrent(client) ? Result("REQUEST_EXPIRED") : Defer(); }
            catch (System.IO.InvalidDataException) { return Result("WMS_DATA_UNAVAILABLE"); }
            catch (Exception error) { ApiDown(client,error); return Defer(); }
            var matches=Hy1PicklistClient.Matches(all,work.Suffix);
            if (matches.Count>1)
            {
                var ambiguous=Result("AMBIGUOUS_PICKLIST",matches.Count);
                ambiguous.Candidates.AddRange(matches.Take(20));
                return ambiguous;
            }
            if (matches.Count==0)
            {
                if (all.Count==0) return Result("WMS_DATA_UNAVAILABLE");
                rate=_firestoreRateLimiter.RecordNotFound(actor,work.RateIdentity,work.PickerUserId,work.RequestId,4);
                var miss=Result(rate.IsLocked ? "PICKER_LOCKED" : "NOT_FOUND");
                miss.Rate=rate;
                return miss;
            }
            code=matches[0];
            if (ApiDone(code)) return Result("ALREADY_CONFIRMED",1);
            if (_apiUncertain.Contains(code)) return Result("WMS_CONFIRM_RESPONSE_MISSING",1);
            if (ApiRepeat(work))
            {
                rate=_firestoreRateLimiter.RecordNotFound(actor,work.RateIdentity,work.PickerUserId,work.RequestId,4,true);
                var locked=Result(rate.IsLocked ? "PICKER_LOCKED" : "CONFIRM_REJECTED",1);
                locked.Rate=rate;
                return locked;
            }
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
            if (status=="CONFIRM_REJECTED") NoteRejected(work);
            if (status=="CONFIRMED" || status=="ALREADY_CONFIRMED")
            {
                _apiRepeats.Remove(Tuple.Create(work.RateIdentity,work.Suffix));
                try { _firestoreRateLimiter.ClearFound(actor,work.RateIdentity); }
                catch { Log("HY1 rate reset unavailable"); }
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
                    var codes=client.Lookup(()=>ApiCurrent(client));
                    var result=new SupraBrowserSearchResult { PicklistCodeCount=codes.Count };
                    foreach (var term in terms)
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
                    try { codes=client.Lookup(()=>ApiCurrent(client)); }
                    catch (System.IO.InvalidDataException) { return "WMS_DATA_UNAVAILABLE"; }
                    if (codes.Count==0) return "WMS_DATA_UNAVAILABLE";
                    if (!codes.Contains(code)) return "NOT_FOUND";
                    return ApiPost(client,code,actor,()=>ApiCurrent(client));
                }
                catch (Exception error) { ApiDown(client,error); return "WMS_CONFIRM_RESPONSE_MISSING"; }
            }
        }
    }
}
