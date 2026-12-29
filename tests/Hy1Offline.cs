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
        Console.WriteLine("HY1 offline cases passed: "+checks);
    }
}
