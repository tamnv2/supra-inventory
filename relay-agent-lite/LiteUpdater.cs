using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text.RegularExpressions;

namespace SupraAgentLite {
    internal sealed class LiteManifest {
        internal string Version,Tag,Source,Sha256,Asset;
        internal long Size;
    }
    internal static class LiteUpdater {
        private const string Base="https://github.com/tamnv2/supra-inventory/releases/download/";
        private static string Get(Dictionary<string,object> m,string k)=>LocalState.Get(m,k);
        internal static LiteManifest Parse(string json,Version current) {
            var m=LocalState.Map(LocalState.Json.DeserializeObject(json));
            if(m==null||Get(m,"schema_version")!="1"||Get(m,"channel")!="agent-lite"||
              !m.TryGetValue("candidate",out var candidate)||!(candidate is bool isCandidate)||isCandidate)throw new InvalidOperationException("OTA_MANIFEST_INVALID");
            var v=Get(m,"version");var tag=Get(m,"tag");var source=Get(m,"source");var asset=Get(m,"asset_name");var hash=Get(m,"sha256");
            if(!UpdateProtocol.ValidVersion(v)||tag!="agent-lite-v"+v||asset!=UpdateProtocol.AssetName(v)||
              !Regex.IsMatch(source??"",@"\A[0-9a-f]{40}\z")||!UpdateProtocol.ValidSha(hash)||
              !long.TryParse(Get(m,"size_bytes"),NumberStyles.None,CultureInfo.InvariantCulture,out var size)||size<=0||size>200*1024*1024)
                throw new InvalidOperationException("OTA_MANIFEST_INVALID");
            if(Version.Parse(v)<=current)return null;
            return new LiteManifest{Version=v,Tag=tag,Source=source,Sha256=hash,Asset=asset,Size=size};
        }
        private static HttpWebResponse Open(string fixedPath){
            var uri=new Uri(Base+fixedPath);
            for(var i=0;i<5;i++){
                if(uri.Scheme!="https"||!string.IsNullOrEmpty(uri.UserInfo)||!uri.IsDefaultPort||
                  (i==0?uri.Host!="github.com":uri.Host!="release-assets.githubusercontent.com"&&uri.Host!="objects.githubusercontent.com"))
                    throw new InvalidOperationException("OTA_REDIRECT_DENIED");
                DirectInternetPolicy.Require(uri);
                var req=(HttpWebRequest)WebRequest.Create(uri);req.Proxy=new DirectInternetPolicy();req.AllowAutoRedirect=false;req.Timeout=15000;req.ReadWriteTimeout=30000;req.UserAgent="SUPRA-Agent-Lite/1.0.0";
                var response=(HttpWebResponse)req.GetResponse();
                var code=(int)response.StatusCode;
                if(code>=300&&code<400){
                    var location=response.Headers["Location"];response.Dispose();
                    if(string.IsNullOrEmpty(location))throw new InvalidOperationException("OTA_REDIRECT_DENIED");
                    uri=new Uri(uri,location);continue;
                }
                if(code!=200){response.Dispose();throw new InvalidOperationException("OTA_HTTP_ERROR");}
                return response;
            }
            throw new InvalidOperationException("OTA_REDIRECT_LIMIT");
        }
        internal static LiteManifest Check(){
            var v=Assembly.GetExecutingAssembly().GetName().Version;
            using(var res=Open("agent-lite-channel/agent-lite-latest.json"))
            using(var stream=res.GetResponseStream())
            using(var data=new MemoryStream()){
                CopyBounded(stream,data,65536);
                return Parse(System.Text.Encoding.UTF8.GetString(data.ToArray()),new Version(v.Major,v.Minor,v.Build));
            }
        }
        private static void CopyBounded(Stream input,Stream output,long limit){
            var buffer=new byte[65536];long total=0;int n;
            while((n=input.Read(buffer,0,buffer.Length))>0){total+=n;if(total>limit)throw new InvalidOperationException("OTA_SIZE_LIMIT");output.Write(buffer,0,n);}
        }
        internal static string Download(LiteManifest m){
            var file=UpdateProtocol.AssetPath(m.Version);Directory.CreateDirectory(Path.GetDirectoryName(file));
            if(UpdateProtocol.Verify(file,m.Size,m.Sha256))return file;
            var temp=file+".download";try{
                using(var response=Open(m.Tag+"/"+m.Asset))
                using(var input=response.GetResponseStream())
                using(var output=new FileStream(temp,FileMode.Create,FileAccess.Write,FileShare.None))CopyBounded(input,output,m.Size);
                if(!UpdateProtocol.Verify(temp,m.Size,m.Sha256))throw new InvalidOperationException("OTA_SHA256_MISMATCH");
                if(File.Exists(file))File.Delete(file);File.Move(temp,file);return file;
            }finally{if(File.Exists(temp))File.Delete(temp);}
        }
        internal static void Prepare(LiteManifest m,string file){
            var target=Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
            if(!UpdateProtocol.SafeTarget(target)||file!=UpdateProtocol.AssetPath(m.Version)||
                !UpdateProtocol.Verify(file,m.Size,m.Sha256)||UpdateProtocol.FileVersion(file)!=Version.Parse(m.Version)||
                Version.Parse(m.Version)<=UpdateProtocol.FileVersion(target))throw new InvalidOperationException("OTA_PLAN_INVALID");
            // Copy only this executable, never an installer or an external script.
            var helper=Path.Combine(Path.GetDirectoryName(file),"SUPRA.Agent.Lite.apply.exe");
            File.Copy(target,helper,true);
            using(var me=Process.GetCurrentProcess())UpdateProtocol.Save(new UpdatePlan{Version=m.Version,Sha256=m.Sha256,Size=m.Size,
                Target=target,OldSha256=UpdateProtocol.Hash(target),ParentPid=me.Id,ParentStartUtcTicks=me.StartTime.ToUniversalTime().Ticks});
            if(Process.Start(new ProcessStartInfo{FileName=helper,Arguments="--apply-portable-update",UseShellExecute=false,CreateNoWindow=true})==null)
                throw new InvalidOperationException("OTA_HELPER_FAILED");
        }
        internal static bool SelfTest(){
            var manifest=new Dictionary<string,object>{{"schema_version",1},{"channel","agent-lite"},{"version","1.0.1"},{"tag","agent-lite-v1.0.1"},{"source",new string('a',40)},{"sha256",new string('b',64)},{"asset_name","SUPRA.Agent.Lite.1.0.1.exe"},{"size_bytes",10},{"candidate",false}};
            if(Parse(LocalState.Json.Serialize(manifest),new Version(1,0,0))?.Version!="1.0.1")return false;
            if(Parse(LocalState.Json.Serialize(manifest),new Version(1,0,1))!=null)return false;
            manifest.Remove("candidate");
            try{Parse(LocalState.Json.Serialize(manifest),new Version(1,0,0));return false;}catch(InvalidOperationException){}
            manifest["candidate"]=false;
            manifest["channel"]="inventory-channel";
            try{Parse(LocalState.Json.Serialize(manifest),new Version(1,0,0));return false;}catch(InvalidOperationException){}
            manifest["channel"]="agent-lite";manifest["candidate"]=true;
            try{Parse(LocalState.Json.Serialize(manifest),new Version(1,0,0));return false;}catch(InvalidOperationException){}
            return true;
        }
    }
}
