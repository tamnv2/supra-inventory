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
        const string SessionPath = "/api/v1/warehouse/zones";
        const string ListPath = "/api/v1/autopp/pickListConfirms";
        const string PostPath = ListPath + "/confirmSkipItem";
        readonly Dictionary<string,string> fields = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 1048576, RecursionLimit = 32 };
        static readonly string[] Required = { "Authorization","Token","APISID","SID","SCID","USID" };
        static readonly string[] Allowed = Required.Concat(new[]{"AppID","Warehouse","X-Geo-Region","User-Agent"}).ToArray();
        static readonly Regex Header = new Regex(@"(?:^|\s)(?:-H|--header)\s+'([^:'\s]+):[ \t]*([^'\r\n]*)'", RegexOptions.IgnoreCase, TimeSpan.FromMilliseconds(200));
        internal static Hy1PicklistClient Parse(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw) || raw.Length > 32768) throw new FormatException();
            var input = raw.Replace("\\\r\n"," ").Replace("\\\n"," ").Trim();
            var first = Regex.Match(input, @"^curl\s+(?:--url(?:\s+|=))?'(https://[^'\s]+)'(?:\s|$)", RegexOptions.CultureInvariant);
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
            if (!c.fields.ContainsKey("AppID")) c.fields["AppID"]="unknown";
            c.fields["Warehouse"] = "HY1";
            return c;
        }

        internal static List<string> Matches(List<string> codes,string suffix)
        {
            if (!Regex.IsMatch(suffix ?? "",@"\A[0-9]{3,20}\z")) throw new FormatException();
            return codes.Where(x=>x.EndsWith(suffix,StringComparison.Ordinal)).Distinct().ToList();
        }

        // Authentication is determined by the protected GET, never by the number of pending orders.
        internal static void CheckSession(Dictionary<string,object> response)
        {
            var root=Map(response);
            CheckEnvelope(root);
            if (!root.ContainsKey("Status") && !root.ContainsKey("Success"))
                throw new Failure("HY1 AUTH · WMS chưa xác nhận phiên.");
            object data;
            if (root.TryGetValue("Data",out data) && data is Dictionary<string,object>)
                CheckEnvelope(Map(data));
            var zones=data as IList;
            if (zones!=null)
                foreach (var zone in zones.OfType<Dictionary<string,object>>())
                {
                    object site;
                    if (Map(zone).TryGetValue("WarehouseCode",out site) && !object.Equals(site,"HY1"))
                        throw new Failure("HY1 SITE · Phản hồi chứa khu vực khác kho HY1.");
                }
        }

        internal void Validate()
        {
            try { CheckSession(Send(SessionPath,"",null,null,true)); }
            catch (InvalidDataException) { throw new Failure("HY1 AUTH · Phản hồi xác thực không hợp lệ."); }
        }

        // Only fixed diagnostics can reach the UI. Never display a server body, URL or exception text.
        internal sealed class Failure : IOException
        {
            internal Failure(string detail) : base(detail) {}
        }

        internal static string Describe(Exception error)
        {
            if (error is Failure) return error.Message;
            if (error is InvalidDataException) return "HY1 DATA · Dữ liệu Picklist thiếu hoặc không đúng cấu trúc.";
            if (error is FormatException) return "HY1 CURL · Kiểm tra định dạng, kho và các trường phiên.";
            if (error is IOException) return "HY1 IO · Không đọc được phản hồi WMS.";
            return "HY1 CLIENT · Không hoàn tất được yêu cầu.";
        }

        internal static Failure HttpError(int code)
        {
            string detail;
            switch (code)
            {
                case 401: detail="WMS từ chối phiên. Hãy lấy phiên mới."; break;
                case 403: detail="WMS từ chối truy cập. Kiểm tra quyền HY1."; break;
                case 407: detail="Proxy yêu cầu xác thực."; break;
                case 429: detail="WMS giới hạn yêu cầu. Vui lòng chờ."; break;
                default: detail=code>=500 ? "Máy chủ WMS báo lỗi." : "WMS không chấp nhận yêu cầu."; break;
            }
            return new Failure("HY1 HTTP "+code+" · "+detail);
        }

        static Dictionary<string,object> Map(object value)
        {
            var source=value as Dictionary<string,object>;
            if (source==null) throw new InvalidDataException();
            var result=new Dictionary<string,object>(StringComparer.OrdinalIgnoreCase);
            foreach (var pair in source)
            {
                if (result.ContainsKey(pair.Key)) throw new InvalidDataException();
                result.Add(pair.Key,pair.Value);
            }
            return result;
        }

        static void CheckEnvelope(Dictionary<string,object> map)
        {
            object value;
            if (map.TryGetValue("WarehouseCode",out value) && !object.Equals(value,"HY1"))
                throw new Failure("HY1 SITE · Dữ liệu trả về không thuộc kho HY1.");
            foreach (var key in new[]{"Status","Success"})
                if (map.TryGetValue(key,out value) && !true.Equals(value) &&
                    !string.Equals(value as string,"true",StringComparison.OrdinalIgnoreCase))
                    throw new Failure("HY1 STATUS · WMS không báo thành công.");
            if (map.TryGetValue("Error",out value) && value!=null && !false.Equals(value) && !object.Equals(value,""))
                throw new InvalidDataException();
        }

        internal static void CheckTotal(Dictionary<string,object> response, int page, int count, ref int? total, int size=100)
        {
            object data;
            response=Map(response);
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
            if (total.HasValue && count!=Math.Min(size,total.Value-size*(page-1)))
                throw new InvalidDataException();
        }

        internal static List<string> DecodePage(Dictionary<string,object> response)
        {
            var root=Map(response);
            CheckEnvelope(root);
            object data;
            if (!root.TryGetValue("Data",out data)) data=root;
            if (data==null)
            {
                int? emptyTotal=null;
                CheckTotal(root,1,0,ref emptyTotal);
                if (emptyTotal!=0) throw new InvalidDataException();
                return new List<string>();
            }
            var envelope = data as Dictionary<string,object>;
            if (envelope != null)
            {
                envelope=Map(envelope);
                CheckEnvelope(envelope);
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
                var row = Map(item);
                object code, site;
                if (row == null || !row.TryGetValue("PickListCode",out code) ||
                    !Regex.IsMatch((code as string ?? "").Trim().ToUpperInvariant(),@"\APL[0-9]{5,20}\z") ||
                    (row.TryGetValue("WarehouseCode",out site) && !object.Equals(site,"HY1")))
                    throw new InvalidDataException();
                codes.Add(((string)code).Trim().ToUpperInvariant());
            }
            if (codes.Count==0 && !root.ContainsKey("Status") && !root.ContainsKey("Success"))
            {
                int? total=null;
                CheckTotal(root,1,0,ref total);
                if (total!=0) throw new InvalidDataException();
            }
            return codes;
        }

        internal static string ListFilter(DateTimeOffset now)
        {
            var day=now.ToOffset(TimeSpan.FromHours(7)).Date;
            return new JavaScriptSerializer().Serialize(new { WarehouseCode="HY1", WarehouseSiteId="", ClientCode="WIN",
                FromDate=day.AddDays(-7).ToString("yyyy-MM-dd",System.Globalization.CultureInfo.InvariantCulture),
                ToDate=day.ToString("yyyy-MM-dd",System.Globalization.CultureInfo.InvariantCulture),
                Content="", Employee="", IsAllowSkipped="" });
        }

        List<string> ReadPage(int page,ref int? total,string filter)
        {
            const int size=100;
            string query = "?filter=" + Uri.EscapeDataString(filter) + "&page=" + page +
                "&limit="+size+"&PageIndex=" + page + "&RecordsPerPage="+size+"&regionCode=null&sort=" +
                Uri.EscapeDataString(json.Serialize(new {CreatedDate="desc"}));
            var response=Send(ListPath,query,null);
            var rows=DecodePage(response);
            CheckPageMetadata(response,page,size);
            CheckTotal(response,page,rows.Count,ref total,size);
            return rows;
        }

        internal static void CheckPageMetadata(Dictionary<string,object> response,int page,int limit)
        {
            object data;
            if (!Map(response).TryGetValue("Data",out data) || !(data is Dictionary<string,object>)) return;
            var envelope=Map(data);
            foreach (var pair in new[]{Tuple.Create("Page",page),Tuple.Create("Limit",limit)})
            {
                object value;
                int parsed;
                if (envelope.TryGetValue(pair.Item1,out value) &&
                    (!int.TryParse(Convert.ToString(value),out parsed) || parsed!=pair.Item2))
                    throw new InvalidDataException();
            }
        }

        readonly Hy1Snapshot snapshot=new Hy1Snapshot();

        internal List<string> Lookup(Func<bool> current,bool refresh=false)
        {
            if (!current()) throw new OperationCanceledException();
            var now=DateTimeOffset.UtcNow;
            return snapshot.Read(ListFilter(now),now,refresh,()=>ReadAll(current,ListFilter(now)));
        }

        List<string> ReadAll(Func<bool> current,string filter)
        {
            var all = new HashSet<string>(StringComparer.Ordinal);
            int? total=null;
            for (int page=1; page<=25; page++)
            {
                if (!current()) throw new OperationCanceledException();
                var rows = ReadPage(page,ref total,filter);
                if (!current()) throw new OperationCanceledException();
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
            return ConfirmResult(result);
        }

        internal static string ConfirmResult(Dictionary<string,object> result)
        {
            object status;
            if (result == null || !Map(result).TryGetValue("Status",out status) || !(status is bool))
                throw new InvalidDataException();
            if (!(bool)status) return "CONFIRM_REJECTED";
            CheckEnvelope(Map(result));
            return "CONFIRMED";
        }

        long nextCall;
        Dictionary<string,object> Send(string path, string query, string body, Func<bool> current=null, bool probe=false)
        {
            // Every caller holds the Agent's single lane, including manual confirmations.
            var delay = nextCall - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (delay > 0) Thread.Sleep((int)Math.Min(250L,delay));
            nextCall = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+250;
            var request = (HttpWebRequest)WebRequest.Create(Root+path+query);
            request.Method = body == null ? "GET" : "POST";
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            request.Timeout = request.ReadWriteTimeout = probe ? 15000 : 4000;
            request.AutomaticDecompression=DecompressionMethods.GZip | DecompressionMethods.Deflate;
            request.UserAgent="SUPRA-Agent/201";
            request.Accept = "application/json, text/plain, */*";
            request.ContentType = "application/json";
            request.Referer = "https://wms-supra.winmart.vn/";
            request.Headers["Origin"] = "https://wms-supra.winmart.vn";
            lock(fields)
            {
                if (fields.Count == 0) throw new ObjectDisposedException("HY1");
                foreach (var field in fields)
                {
                    if (field.Key=="User-Agent") request.UserAgent=field.Value;
                    else request.Headers[field.Key] = field.Value;
                }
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
                    if ((int)response.StatusCode != 200) throw HttpError((int)response.StatusCode);
                    if (response.ContentLength > 1048576)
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
                        try { return Map(json.DeserializeObject(content.ToString())); }
                        catch (ArgumentException) { throw new Failure("HY1 JSON · WMS trả về nội dung không phải JSON hợp lệ."); }
                        catch (InvalidOperationException) { throw new Failure("HY1 JSON · Không đọc được JSON từ WMS."); }
                    }
                }
            }
            catch (WebException e)
            {
                using (var response=e.Response as HttpWebResponse)
                    if (response!=null) throw HttpError((int)response.StatusCode);
                if (e.Status==WebExceptionStatus.Timeout) throw new Failure("HY1 TIMEOUT · WMS phản hồi quá chậm.");
                if (e.Status==WebExceptionStatus.NameResolutionFailure) throw new Failure("HY1 DNS · Không phân giải được tên máy chủ WMS.");
                if (e.Status==WebExceptionStatus.SecureChannelFailure || e.Status==WebExceptionStatus.TrustFailure)
                    throw new Failure("HY1 TLS · Không thiết lập được kết nối bảo mật.");
                throw new Failure("HY1 NET · "+e.Status.ToString());
            }
        }

        public void Dispose() { lock(fields) fields.Clear(); snapshot.Clear(); }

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

    // Sessions own their snapshot. Never publish a partial page sequence or reuse it after refresh failure.
    internal sealed class Hy1Snapshot
    {
        readonly object gate=new object();
        List<string> codes;
        string filter;
        DateTimeOffset expires;
        bool disposed;

        internal List<string> Read(string key,DateTimeOffset now,bool refresh,Func<List<string>> fetch)
        {
            lock(gate)
            {
                if (disposed) throw new ObjectDisposedException("HY1 snapshot");
                if (!refresh && codes!=null && filter==key && now<expires) return new List<string>(codes);
                codes=null;
            }
            var complete=fetch(); // existing Agent lane serializes reads
            if (complete==null) throw new InvalidDataException();
            lock(gate)
            {
                if (disposed) throw new ObjectDisposedException("HY1 snapshot");
                codes=new List<string>(complete);
                filter=key;
                expires=now.AddSeconds(30);
                return new List<string>(codes);
            }
        }

        internal void Clear() { lock(gate) { disposed=true; codes=null; filter=null; } }
    }

    // Distinct submission IDs within a sliding minute; a transport replay is not another strike.
    internal sealed class Hy1AttemptWindow
    {
        readonly Dictionary<Tuple<string,string,string>,List<Tuple<string,DateTime>>> attempts=
            new Dictionary<Tuple<string,string,string>,List<Tuple<string,DateTime>>>();

        List<Tuple<string,DateTime>> Get(string picker,string kind,string code,DateTime now)
        {
            foreach (var pair in attempts.ToArray())
            {
                pair.Value.RemoveAll(x=>x.Item2<=now);
                if (pair.Value.Count==0) attempts.Remove(pair.Key);
            }
            var key=Tuple.Create(picker,kind,code);
            List<Tuple<string,DateTime>> list;
            if (!attempts.TryGetValue(key,out list)) attempts[key]=list=new List<Tuple<string,DateTime>>();
            return list;
        }

        internal bool Seen(string picker,string kind,string code,string id,DateTime now)
        { return Get(picker,kind,code,now).Any(x=>x.Item1==id); }

        internal int Count(string picker,string kind,string code,DateTime now)
        { return Get(picker,kind,code,now).Count; }

        internal int Note(string picker,string kind,string code,string id,DateTime now)
        {
            var list=Get(picker,kind,code,now);
            if (!list.Any(x=>x.Item1==id)) list.Add(Tuple.Create(id,now.AddSeconds(60)));
            return list.Count;
        }

        internal void Reset(string picker,string kind,string code)
        { attempts.Remove(Tuple.Create(picker,kind,code)); }
    }

}
