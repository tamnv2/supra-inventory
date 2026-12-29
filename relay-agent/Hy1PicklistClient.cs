using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Security.Cryptography;

namespace SupraInventoryRelayAgent
{
    // The operator supplies text. No shell, clipboard reader, browser capture or persistence.
    internal sealed class Hy1PicklistClient : IDisposable
    {
        const string Root = "https://api-supra.winmart.vn/sft3-hy1";
        const string ListPath = "/api/v1/autopp/pickListConfirms";
        const string PostPath = ListPath + "/confirmSkipItem";
        readonly Dictionary<string,string> fields = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 1048576, RecursionLimit = 32 };
        static readonly string[] Required = { "Authorization","Token","APISID","SID","SCID","USID" };
        static readonly string[] Allowed = Required.Concat(new[]{"AppID","Warehouse","X-Geo-Region"}).ToArray();
        static readonly Regex Header = new Regex(@"(?:^|\s)(?:-H|--header)\s+'([^:'\s]+):[ \t]*([^'\r\n]*)'", RegexOptions.IgnoreCase, TimeSpan.FromMilliseconds(200));
        internal static Hy1PicklistClient Parse(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw) || raw.Length > 32768) throw new FormatException();
            var input = raw.Replace("\\\r\n"," ").Replace("\\\n"," ").Trim();
            var first = Regex.Match(input, @"^curl\s+'(https://[^'\s]+)'(?:\s|$)", RegexOptions.CultureInvariant);
            Uri uri;
            if (!first.Success || !Uri.TryCreate(first.Groups[1].Value, UriKind.Absolute, out uri)
                || uri.Scheme != "https" || !uri.IsDefaultPort || uri.Host != "api-supra.winmart.vn"
                || uri.UserInfo.Length != 0 || !uri.AbsolutePath.StartsWith("/sft3-hy1/api/",StringComparison.Ordinal))
                throw new FormatException();
            var c = new Hy1PicklistClient();
            foreach (Match h in Header.Matches(input))
            {
                var key = Allowed.FirstOrDefault(k => string.Equals(k,h.Groups[1].Value,StringComparison.OrdinalIgnoreCase));
                if (key == null) continue;
                var value = h.Groups[2].Value.Trim();
                if (c.fields.ContainsKey(key) || value.Length == 0 || value.Length > 8192 ||
                    value.Any(ch => ch < 32 || ch > 126)) throw new FormatException();
                c.fields.Add(key,value);
            }
            if (Required.Any(k => !c.fields.ContainsKey(k)) ||
                !c.fields["USID"].StartsWith("hy1",StringComparison.OrdinalIgnoreCase) ||
                (c.fields.ContainsKey("Warehouse") && !string.Equals(c.fields["Warehouse"],"HY1",StringComparison.OrdinalIgnoreCase)))
                throw new FormatException();
            c.fields["Warehouse"] = "HY1";
            return c;
        }

        internal static List<string> Matches(List<string> codes,string suffix)
        {
            if (!Regex.IsMatch(suffix ?? "",@"\A[0-9]{3,20}\z")) throw new FormatException();
            return codes.Where(x=>x.EndsWith(suffix,StringComparison.Ordinal)).Distinct().ToList();
        }

        internal void Validate() { int? total=null; ReadPage(1,ref total); }

        internal static void CheckTotal(Dictionary<string,object> response, int page, int count, ref int? total)
        {
            object data;
            response.TryGetValue("Data",out data);
            foreach (var map in new[]{response, data as Dictionary<string,object>})
            {
                if (map==null) continue;
                foreach (var field in map)
                {
                    var key=field.Key.Replace("_","").ToLowerInvariant();
                    if (key!="total" && key!="totalcount" && key!="totalrecords" &&
                        key!="recordcount" && key!="recordscount") continue;
                    int value;
                    if (!int.TryParse(Convert.ToString(field.Value),out value) || value<0 ||
                        (total.HasValue && total.Value!=value)) throw new InvalidDataException();
                    total=value;
                }
            }
            if (total.HasValue && count!=Math.Min(100,total.Value-100*(page-1)))
                throw new InvalidDataException();
        }

        internal static List<string> DecodePage(Dictionary<string,object> response)
        {
            object status, data;
            if (response == null || !response.TryGetValue("Status",out status) || !true.Equals(status) ||
                !response.TryGetValue("Data",out data)) throw new InvalidDataException();
            var envelope = data as Dictionary<string,object>;
            if (envelope != null)
            {
                var arrays = envelope.Where(x => Regex.IsMatch(x.Key,@"\A(items|records|rows|results?|list|data)\z",RegexOptions.IgnoreCase))
                    .Select(x=>x.Value).OfType<IList>().ToList();
                if (arrays.Count != 1) throw new InvalidDataException();
                data = arrays[0];
            }
            var rows = data as IList;
            if (rows == null || rows.Count > 100) throw new InvalidDataException();
            var codes = new List<string>();
            foreach (var item in rows)
            {
                var row = item as Dictionary<string,object>;
                object code, site;
                if (row == null || !row.TryGetValue("PickListCode",out code) ||
                    !Regex.IsMatch(code as string ?? "",@"\APL[0-9]{5,20}\z") ||
                    (row.TryGetValue("WarehouseCode",out site) && !object.Equals(site,"HY1")))
                    throw new InvalidDataException();
                codes.Add((string)code);
            }
            return codes;
        }

        List<string> ReadPage(int page,ref int? total)
        {
            var filter = new { WarehouseCode="HY1", WarehouseSiteId="", ClientCode="WIN", FromDate="", ToDate="", Content="", Employee="", IsAllowSkipped="" };
            string query = "?filter=" + Uri.EscapeDataString(json.Serialize(filter)) + "&page=" + page +
                "&limit=100&PageIndex=" + page + "&RecordsPerPage=100&regionCode=null&sort=" +
                Uri.EscapeDataString(json.Serialize(new {CreatedDate="desc"}));
            var response=Send(ListPath,query,null);
            var rows=DecodePage(response);
            CheckTotal(response,page,rows.Count,ref total);
            return rows;
        }

        internal List<string> Lookup(Func<bool> current)
        {
            var all = new HashSet<string>(StringComparer.Ordinal);
            int? total=null;
            for (int page=1; page<=25; page++)
            {
                if (!current()) throw new OperationCanceledException();
                var rows = ReadPage(page,ref total);
                foreach (var code in rows) if (!all.Add(code)) throw new InvalidDataException();
                if (rows.Count < 100 || total==all.Count) return all.OrderBy(x=>x,StringComparer.Ordinal).ToList();
            }
            throw new InvalidDataException(); // partial data must never resolve an ambiguous suffix
        }

        internal string Confirm(string code, Func<bool> current)
        {
            if (!Regex.IsMatch(code ?? "",@"\APL[0-9]{5,20}\z")) throw new FormatException();
            var body = json.Serialize(new { PickListCodes=new[]{code}, IsAllowSkipped=true,
                RemainSkip=1, WarehouseCode="HY1", EnableDCSite=false });
            var result = Send(PostPath,"",body,current);
            object status;
            if (result == null || !result.TryGetValue("Status",out status) || !(status is bool))
                throw new InvalidDataException();
            return (bool)status ? "CONFIRMED" : "CONFIRM_REJECTED";
        }

        long nextCall;
        Dictionary<string,object> Send(string path, string query, string body, Func<bool> current=null)
        {
            // Every caller holds the Agent's single lane, including manual confirmations.
            var delay = nextCall - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (delay > 0) Thread.Sleep((int)Math.Min(250L,delay));
            nextCall = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+250;
            var request = (HttpWebRequest)WebRequest.Create(Root+path+query);
            request.Method = body == null ? "GET" : "POST";
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            request.Timeout = request.ReadWriteTimeout = 4000;
            request.Accept = "application/json";
            request.ContentType = "application/json";
            request.Referer = "https://wms-supra.winmart.vn/";
            request.Headers["Origin"] = "https://wms-supra.winmart.vn";
            lock(fields)
            {
                if (fields.Count == 0) throw new ObjectDisposedException("HY1");
                foreach (var field in fields) request.Headers[field.Key] = field.Value;
            }
            var signature = CreateSignature(path);
            request.Headers["X-Signature"] = signature.Item1;
            request.Headers["X-Signature-Nonce"] = signature.Item2;
            try
            {
                if (body != null)
                {
                    if (current==null || !current()) throw new OperationCanceledException();
                    var bytes = Encoding.UTF8.GetBytes(body);
                    request.ContentLength = bytes.Length;
                    using (var stream = request.GetRequestStream()) stream.Write(bytes,0,bytes.Length);
                }
                using (var response = (HttpWebResponse)request.GetResponse())
                {
                    if ((int)response.StatusCode != 200 || response.ContentLength > 1048576)
                        throw new InvalidDataException();
                    using (var reader = new StreamReader(response.GetResponseStream(),Encoding.UTF8))
                    {
                        var buffer = new char[4096];
                        var content = new StringBuilder();
                        int n;
                        while ((n = reader.Read(buffer,0,buffer.Length)) > 0)
                        {
                            if (content.Length+n > 1048576) throw new InvalidDataException();
                            content.Append(buffer,0,n);
                        }
                        return json.DeserializeObject(content.ToString()) as Dictionary<string,object>;
                    }
                }
            }
            catch (WebException e)
            {
                if (e.Response != null) e.Response.Dispose();
                throw new IOException("HY1_HTTP");
            }
        }

        public void Dispose() { lock(fields) fields.Clear(); }

        private static Tuple<string, string> CreateSignature(string signPath)
        {
            const string prefix = "910";
            var r10 = RandomAlphaNumeric(10);
            var r4 = RandomAlphaNumeric(4);
            var ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString();
            var key = Encoding.UTF8.GetBytes(prefix + ts + r4);
            var message = Encoding.UTF8.GetBytes(r10 + "|" + signPath);
            byte[] hash;
            using (var hmac = new HMACSHA256(key)) hash = hmac.ComputeHash(message);
            var hex = new StringBuilder(hash.Length * 2);
            foreach (var item in hash) hex.Append(item.ToString("x2"));
            return Tuple.Create(prefix + hex, r10 + r4 + ts);
        }

        private static string RandomAlphaNumeric(int length)
        {
            const string alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
            var bytes = new byte[length];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
            var output = new char[length];
            for (var i = 0; i < length; i++) output[i] = alphabet[bytes[i] % alphabet.Length];
            return new string(output);
        }
    }
}
