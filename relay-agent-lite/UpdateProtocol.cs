using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace SupraAgentLite {
    internal sealed class UpdatePlan {
        public string Version {get;set;}
        public string Sha256 {get;set;}
        public long Size {get;set;}
        public int ParentPid {get;set;}
        public long ParentStartUtcTicks {get;set;}
    }
    internal static class UpdateProtocol {
        internal const string ExeName="SUPRA.Agent.Lite.exe";
        internal const string HelperName="SUPRA.Agent.Lite.Update.exe";
        internal static string ProductRoot=>Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"SUPRA Agent Lite");
        internal static string AppDir=>Path.Combine(ProductRoot,"App");
        internal static string Updates=>Path.Combine(ProductRoot,"Data","Updates");
        internal static string PlanPath=>Path.Combine(Updates,"apply.dpapi");
        private static byte[] Entropy=>Encoding.UTF8.GetBytes("SUPRA.Agent.Lite.Update.v1");
        internal static bool ValidVersion(string v)=>v!=null&&Regex.IsMatch(v,@"\A[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\z")&&Version.TryParse(v,out _);
        internal static bool ValidSha(string hash)=>hash!=null&&Regex.IsMatch(hash,@"\A[0-9a-f]{64}\z");
        internal static string InstallerName(string v){if(!ValidVersion(v))throw new InvalidOperationException("OTA_VERSION_INVALID");return "SUPRA.Agent.Lite.Setup."+v+".exe";}
        internal static string InstallerPath(string v)=>Path.Combine(Updates,v,InstallerName(v));
        internal static string Hash(string file){using(var s=File.OpenRead(file))using(var sha=SHA256.Create())return BitConverter.ToString(sha.ComputeHash(s)).Replace("-","").ToLowerInvariant();}
        internal static bool Verify(string file,long size,string hash)=>ValidSha(hash)&&size>0&&size<=200*1024*1024&&File.Exists(file)&&new FileInfo(file).Length==size&&Hash(file)==hash;
        internal static bool IsPortableExecutable(string file){
            using(var stream=File.OpenRead(file))
            using(var reader=new BinaryReader(stream)){
                if(stream.Length<64||reader.ReadUInt16()!=0x5a4d)return false;
                stream.Position=60;var pe=reader.ReadInt32();
                if(pe<64||pe>stream.Length-26)return false;
                stream.Position=pe;
                if(reader.ReadUInt32()!=0x00004550)return false;
                var machine=reader.ReadUInt16();
                var sections=reader.ReadUInt16();
                stream.Position=pe+20;
                var optionalSize=reader.ReadUInt16();
                var flags=reader.ReadUInt16();
                if((machine!=0x14c&&machine!=0x8664)||sections==0||optionalSize<2||
                    (flags&2)==0||(flags&0x2000)!=0||
                    pe+24L+optionalSize+40L*sections>stream.Length)return false;
                var magic=reader.ReadUInt16();
                return (machine==0x14c&&magic==0x10b)||(machine==0x8664&&magic==0x20b);
            }
        }
        internal static Version InstalledVersion(){
            var file=Path.Combine(AppDir,ExeName);if(!File.Exists(file))throw new InvalidOperationException("LITE_INSTALL_REQUIRED");
            var info=FileVersionInfo.GetVersionInfo(file);
            return new Version(info.FileMajorPart,info.FileMinorPart,info.FileBuildPart);
        }
        internal static void Save(UpdatePlan p){
            Directory.CreateDirectory(Updates);
            var raw=Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(p));
            try{File.WriteAllBytes(PlanPath,ProtectedData.Protect(raw,Entropy,DataProtectionScope.CurrentUser));}finally{Array.Clear(raw,0,raw.Length);}
        }
        internal static UpdatePlan Load(){
            var raw=ProtectedData.Unprotect(File.ReadAllBytes(PlanPath),Entropy,DataProtectionScope.CurrentUser);
            try{return new JavaScriptSerializer().Deserialize<UpdatePlan>(Encoding.UTF8.GetString(raw));}finally{Array.Clear(raw,0,raw.Length);}
        }
        internal static void Log(string code){
            try{Directory.CreateDirectory(Updates);File.AppendAllText(Path.Combine(Updates,"update.log"),DateTime.UtcNow.ToString("o")+" "+code+Environment.NewLine);}catch{}
        }
        internal static bool Reparse(string path)=>(File.GetAttributes(path)&FileAttributes.ReparsePoint)!=0;
    }
}
