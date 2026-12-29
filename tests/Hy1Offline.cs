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
        Console.WriteLine("HY1 offline cases passed: "+checks);
    }
}
