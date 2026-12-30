using System;
using System.IO;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using SupraInventoryRelayAgent;

class Hy1Offline
{
    static int checks;
    static void Assert(bool ok) { if (!ok) throw new Exception("case "+checks); checks++; }
    static void Invalid(Action test)
    {
        try { test(); }
        catch (Hy1PicklistClient.Failure) { checks++; return; }
        catch (FormatException) { checks++; return; }
        catch (InvalidDataException) { checks++; return; }
        throw new Exception("expected refusal "+checks);
    }
    static Dictionary<string,object> Page(string data)
    {
        return new JavaScriptSerializer().DeserializeObject(data) as Dictionary<string,object>;
    }
    static void Main()
    {
        var raw="curl 'https://api-supra.winmart.vn/sft3-hy1/api/example'";
        foreach(var name in new[]{"Authorization","Token","APISID","SID","SCID","USID"})
            raw+=" \\\n -H '"+name+": hy1-test'";
        using (var c=Hy1PicklistClient.Parse(raw)) Assert(c!=null);
        Invalid(()=>Hy1PicklistClient.Parse(raw.Replace("hy1-test","other")));
        Invalid(()=>Hy1PicklistClient.Parse(raw.Replace("winmart.vn","example.org")));
        Invalid(()=>Hy1PicklistClient.Parse(raw+" -H 'Warehouse: HY2'"));
        Invalid(()=>Hy1PicklistClient.Parse(raw+" -H 'SID: duplicate'"));
        Invalid(()=>Hy1PicklistClient.Parse(raw.Replace("Token:","no:")));
        Invalid(()=>Hy1PicklistClient.Parse("bash "+raw));
        Invalid(()=>Hy1PicklistClient.Parse(raw.Replace("https:","http:")));
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""Status"":false,""Data"":[]}")));
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""Status"":true,""Data"":[{}]}")));
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""Status"":true,""Data"":[{""WarehouseCode"":""HY2"",""PickListCode"":""PL00123""}]}")));
        Assert(Hy1PicklistClient.DecodePage(Page(@"{""Status"":true,""Data"":[]}")).Count==0);
        var list=Hy1PicklistClient.DecodePage(Page(@"{""Status"":true,""Data"":[{""PickListCode"":""PL10123""},{""PickListCode"":""PL20123""}]}"));
        Assert(list.Count==2);
        Assert(Hy1PicklistClient.Matches(list,"123").Count==2);
        Assert(Hy1PicklistClient.Matches(list,"10123")[0]=="PL10123");
        Assert(Hy1PicklistClient.Matches(list,"124").Count==0);
        Invalid(()=>Hy1PicklistClient.Matches(list,"12"));
        int? total=null;
        Hy1PicklistClient.CheckTotal(Page(@"{""TotalCount"":101}"),1,100,ref total);
        Assert(total==101);
        Invalid(()=>Hy1PicklistClient.CheckTotal(Page(@"{""TotalCount"":101}"),2,0,ref total));
        Invalid(()=>Hy1PicklistClient.CheckTotal(Page(@"{""TotalCount"":102}"),2,2,ref total));
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""Status"":true,""Data"":{""Other"":[]}}")));
        var edge=raw.Replace("curl '","curl --url '").Replace("api/example","api/v1/so/list?page=1")+
            " -H 'warehouse: HY1' -H 'User-Agent: test' -H 'x-geo-region;'";
        using(var client=Hy1PicklistClient.Parse(edge)) Assert(client!=null);
        using(var client=Hy1PicklistClient.Parse(edge.Replace("--url ","--url="))) Assert(client!=null);
        Invalid(()=>Hy1PicklistClient.Parse(edge.Replace("winmart.vn","winmart.vn.example.org")));
        Invalid(()=>Hy1PicklistClient.Parse(edge.Replace("sft3-hy1","sft3-hy2")));
        Invalid(()=>Hy1PicklistClient.Parse(edge.Replace("hy1-test","other")));
        Assert(Hy1PicklistClient.DecodePage(Page(@"{""data"":{""items"":[{""pickListCode"":""pl01234 ""}]}}"))[0]=="PL01234");
        Assert(Hy1PicklistClient.DecodePage(Page(@"{""totalCount"":0,""data"":[]}")).Count==0);
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""data"":[]}")));
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""status"":false,""data"":[{""PickListCode"":""PL01234""}]}")));
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""status"":true,""data"":{""items"":[],""rows"":[]}}")));
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""Status"":true,""data"":[{""PickListCode"":""PL01234"",""warehouseCode"":""HY2""}]}")));
        total=null;
        Hy1PicklistClient.CheckTotal(Page(@"{""TotalCount"":101}"),1,1,ref total,1);
        Assert(total==101);
        foreach(int code in new[]{401,403,407,429,500})
            Assert(Hy1PicklistClient.Describe(Hy1PicklistClient.HttpError(code)).Contains(code.ToString()));
        Assert(!Hy1PicklistClient.Describe(new Exception("private")).Contains("private"));
        Assert(Hy1PicklistClient.DecodePage(Page(@"{""Status"":true,""Data"":null,""TotalRecords"":0}")).Count==0);
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""Status"":true,""Data"":null}")));
        Invalid(()=>Hy1PicklistClient.DecodePage(Page(@"{""Status"":false,""Data"":null,""TotalRecords"":0}")));
        Hy1PicklistClient.CheckSession(Page(@"{""Status"":true}")); checks++;
        Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Data"":null}")); checks++;
        Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Data"":[]}")); checks++;
        Hy1PicklistClient.CheckSession(Page(@"{""success"":true,""Data"":{}}")); checks++;
        Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Data"":[{""ZoneCode"":""Z1""}]}")); checks++;
        Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Data"":{""Items"":[]}}")); checks++;
        Hy1PicklistClient.CheckSession(Page(@"{""Status"":""true"",""WarehouseCode"":""HY1""}")); checks++;
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Status"":false}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Success"":false,""Data"":[]}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Success"":false}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Error"":""denied""}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""WarehouseCode"":""HY2""}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Data"":{""WarehouseCode"":""HY2""}}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Data"":{""Success"":false}}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Data"":[]}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Status"":1}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(Page(@"{""Status"":true,""Data"":[{""WarehouseCode"":""HY2""}]}")));
        Invalid(()=>Hy1PicklistClient.CheckSession(null));
        var before=new DateTimeOffset(2026,1,1,16,59,59,TimeSpan.Zero);
        var after=before.AddSeconds(1);
        var filter=Page(Hy1PicklistClient.ListFilter(before));
        Assert((string)filter["FromDate"]=="2025-12-25" && (string)filter["ToDate"]=="2026-01-01");
        filter=Page(Hy1PicklistClient.ListFilter(after));
        Assert((string)filter["FromDate"]=="2025-12-26" && (string)filter["ToDate"]=="2026-01-02");
        Assert((string)filter["WarehouseCode"]=="HY1" && (string)filter["ClientCode"]=="WIN" && (string)filter["WarehouseSiteId"]=="");
        var actualShape=Page(@"{""Status"":true,""Data"":{""Rows"":[{""WarehouseSiteId"":""1291"",""PickListCode"":""PL0000000123"",""Status"":""PickingAfterPacked"",""RemainSkip"":1},{""PickListCode"":""PL0000001123""}],""Total"":2,""Page"":1,""Limit"":100}}");
        var actualCodes=Hy1PicklistClient.DecodePage(actualShape);
        total=null;
        Hy1PicklistClient.CheckTotal(actualShape,1,actualCodes.Count,ref total);
        Hy1PicklistClient.CheckPageMetadata(actualShape,1,100);
        Assert(total==2 && actualCodes.Count==2 && Hy1PicklistClient.Matches(actualCodes,"123").Count==2);
        Invalid(()=>Hy1PicklistClient.CheckPageMetadata(actualShape,2,100));
        Invalid(()=>Hy1PicklistClient.CheckPageMetadata(actualShape,1,10));
        var empty=Page(@"{""Status"":true,""Data"":{""Rows"":[],""Total"":0,""Page"":1,""Limit"":100}}");
        total=null;
        Hy1PicklistClient.CheckTotal(empty,1,Hy1PicklistClient.DecodePage(empty).Count,ref total);
        Assert(total==0);
        Assert(Hy1PicklistClient.ConfirmResult(Page(@"{""Status"":true,""Data"":{}}"))=="CONFIRMED");
        Assert(Hy1PicklistClient.ConfirmResult(Page(@"{""Status"":false,""Data"":{}}"))=="CONFIRM_REJECTED");
        Invalid(()=>Hy1PicklistClient.ConfirmResult(Page(@"{""Status"":true,""Error"":""denied""}")));
        Invalid(()=>Hy1PicklistClient.ConfirmResult(Page(@"{""Data"":{}}")));
        var snap=new Hy1Snapshot();
        int reads=0;
        Func<List<string>> fetch=()=>{reads++;return new List<string>(actualCodes);};
        var first=snap.Read("day1",before,false,fetch);
        first.Clear();
        Assert(snap.Read("day1",before.AddSeconds(1),false,fetch).Count==2 && reads==1);
        Assert(snap.Read("day1",before.AddSeconds(2),true,fetch).Count==2 && reads==2);
        Assert(snap.Read("day1",before.AddSeconds(32),false,fetch).Count==2 && reads==3);
        Assert(snap.Read("day2",after,false,fetch).Count==2 && reads==4);
        Invalid(()=>snap.Read("day2",after,true,()=>{throw new InvalidDataException();}));
        Assert(snap.Read("day2",after,false,fetch).Count==2 && reads==5);
        snap.Clear();
        try { snap.Read("day2",after,false,fetch); throw new Exception("disposed snapshot"); }
        catch (ObjectDisposedException) { checks++; }
        var window=new Hy1AttemptWindow();
        var t=before.UtcDateTime;
        Assert(window.Note("picker1","done","PL0000000123","one",t)==1);
        Assert(window.Note("picker1","done","PL0000000123","one",t.AddSeconds(1))==1);
        Assert(window.Note("picker1","done","PL0000000123","two",t.AddSeconds(20))==2);
        Assert(window.Note("picker1","done","PL0000000123","three",t.AddSeconds(59))==3);
        Assert(window.Count("picker1","done","PL0000000123",t.AddSeconds(60))==2);
        Assert(window.Count("picker2","done","PL0000000123",t.AddSeconds(61))==0);
        Assert(window.Count("picker1","rejected","PL0000000123",t.AddSeconds(61))==0);
        Assert(window.Note("picker1","rejected","PL0000000123","four",t.AddSeconds(61))==1);
        Assert(window.Note("picker1","rejected","PL0000000123","five",t.AddSeconds(62))==2);
        Assert(window.Seen("picker1","rejected","PL0000000123","five",t.AddSeconds(62)));
        window.Reset("picker1","rejected","PL0000000123");
        Assert(window.Count("picker1","rejected","PL0000000123",t.AddSeconds(62))==0);
        var recovery=new Hy1SessionRecovery();
        var timeout=new Hy1PicklistClient.Failure("private","TIMEOUT");
        var net=new Hy1PicklistClient.Failure("private","NETWORK");
        foreach(var err in new Exception[]{timeout,net,Hy1PicklistClient.HttpError(403),Hy1PicklistClient.HttpError(407),Hy1PicklistClient.HttpError(429),Hy1PicklistClient.HttpError(503),new InvalidDataException()})
        { recovery.Observe(err); Assert(!recovery.Suspected && !recovery.Expired); }
        Assert(!recovery.Probe(()=>{throw new Exception("must not probe");}));
        recovery.Observe(Hy1PicklistClient.HttpError(401));
        Assert(recovery.Suspected && !recovery.Expired);
        try { recovery.Probe(()=>{throw timeout;}); throw new Exception("must not swallow timeout"); }
        catch(Hy1PicklistClient.Failure) { Assert(recovery.Suspected && !recovery.Expired); }
        try { recovery.Probe(()=>{throw Hy1PicklistClient.HttpError(403);}); throw new Exception("must not swallow 403"); }
        catch(Hy1PicklistClient.Failure) { Assert(!recovery.Expired); }
        Assert(!recovery.Probe(()=>{}) && !recovery.Suspected && !recovery.Expired);
        recovery.Observe(Hy1PicklistClient.HttpError(401));
        recovery.DelayProbe(before);
        Assert(!recovery.CanProbe(before.AddSeconds(9)) && recovery.CanProbe(before.AddSeconds(10)));
        Assert(recovery.Probe(()=>{throw Hy1PicklistClient.HttpError(401);}) && recovery.Expired);
        Assert(Hy1SessionRecovery.RetryRead(timeout) && Hy1SessionRecovery.RetryRead(net));
        foreach(int http in new[]{500,502,503,504}) Assert(Hy1SessionRecovery.RetryRead(Hy1PicklistClient.HttpError(http)));
        foreach(int http in new[]{401,403,407,429,501}) Assert(!Hy1SessionRecovery.RetryRead(Hy1PicklistClient.HttpError(http)));
        Assert(!Hy1SessionRecovery.RetryRead(new InvalidDataException()));
        Assert(Hy1SessionRecovery.RequestTimeout(()=>25000)==10000 && Hy1SessionRecovery.RequestTimeout(()=>800)==800 && Hy1SessionRecovery.RequestTimeout(()=>-1)==0);
        Assert(!Hy1SessionRecovery.Diagnostic(timeout).Contains("private"));
        var cooldown=new Hy1Cooldown();
        Assert(!cooldown.Blocked(before));
        cooldown.Set("60",before);
        Assert(cooldown.Blocked(before.AddSeconds(59)) && !cooldown.Blocked(before.AddSeconds(60)));
        cooldown.Set(before.AddMinutes(2).ToString("r"),before);
        Assert(cooldown.Blocked(before.AddSeconds(119)) && !cooldown.Blocked(before.AddSeconds(120)));
        cooldown.Set(null,before.AddMinutes(3));
        Assert(cooldown.Blocked(before.AddSeconds(209)) && !cooldown.Blocked(before.AddSeconds(210)));
        Assert(Hy1UiStatus.Role(false,false,false,false).Contains("khởi tạo"));
        Assert(Hy1UiStatus.Role(true,false,true,false).Contains("chờ quyền PRIMARY"));
        Assert(Hy1UiStatus.Role(true,true,true,true).Contains("Đang xử lý"));
        Assert(Hy1UiStatus.Role(true,true,false,true).Contains("PRIMARY") && !Hy1UiStatus.Role(true,true,false,true).Contains("chờ quyền"));
        Assert(Hy1UiStatus.Role(true,true,true,false).Contains("Tạm dừng"));
        Console.WriteLine("HY1 offline cases passed: "+checks);
    }
}
