using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Threading;

namespace SupraAgentLite {
    internal static class PortableUpdate {
        internal static int Apply(){
            using(var mutex=new Mutex(true,@"Local\SUPRA.Agent.Lite.Update.v1",out var first)){
                if(!first)return 8;
                try{return Run();}catch(Exception e){UpdateProtocol.Log("OTA_FAILED_"+e.GetType().Name);return 1;}
            }
        }
        private static int Run(){
            var p=UpdateProtocol.Load();
            if(p==null||!UpdateProtocol.ValidVersion(p.Version)||!UpdateProtocol.ValidSha(p.OldSha256)||
               !UpdateProtocol.SafeTarget(p.Target)||UpdateProtocol.Hash(p.Target)!=p.OldSha256||
               UpdateProtocol.Hash(Assembly.GetExecutingAssembly().Location)!=p.OldSha256)
                throw new InvalidOperationException("OTA_PLAN_INVALID");
            var download=UpdateProtocol.AssetPath(p.Version);
            if(!UpdateProtocol.Verify(download,p.Size,p.Sha256))throw new InvalidOperationException("OTA_HASH_INVALID");
            File.Delete(UpdateProtocol.PlanPath);
            try{
                using(var parent=Process.GetProcessById(p.ParentPid)){
                    if(parent.StartTime.ToUniversalTime().Ticks==p.ParentStartUtcTicks&&!parent.WaitForExit(30000))
                        throw new InvalidOperationException("OTA_PARENT_ACTIVE");
                }
            }catch(ArgumentException){}
            var target=p.Target;
            if(!UpdateProtocol.SafeTarget(target)||UpdateProtocol.Hash(target)!=p.OldSha256)
                throw new InvalidOperationException("OTA_TARGET_CHANGED");
            int result=0;
            // A second portable instance must not start during replacement.
            using(var app=new Mutex(false,@"Local\SUPRA.Agent.Lite.v1")){
                if(!app.WaitOne(0))throw new InvalidOperationException("OTA_APP_ACTIVE");
                try{
                    if(UpdateProtocol.FileVersion(download)!=Version.Parse(p.Version)||
                       Version.Parse(p.Version)<=UpdateProtocol.FileVersion(target))
                        throw new InvalidOperationException("OTA_VERSION_INVALID");
                    var staged=target+".update-"+Guid.NewGuid().ToString("N");
                    var backup=target+".rollback-"+Guid.NewGuid().ToString("N");
                    var changed=false;
                    try{
                        File.Copy(download,staged,false);
                        if(!UpdateProtocol.Verify(staged,p.Size,p.Sha256))throw new InvalidOperationException("OTA_STAGE_HASH");
                        File.Replace(staged,target,backup);
                        changed=true;
                        if(!UpdateProtocol.Verify(target,p.Size,p.Sha256)||!SelfTest(target))
                            throw new InvalidOperationException("OTA_NEW_EXE_INVALID");
                        try{if(File.Exists(backup))File.Delete(backup);}catch{UpdateProtocol.Log("OTA_BACKUP_RETAINED");}
                        UpdateProtocol.Log("OTA_APPLY_PASS");
                    }catch(Exception e){
                        UpdateProtocol.Log("OTA_APPLY_FAILED_"+e.GetType().Name);
                        if(changed){
                            if(!File.Exists(backup)||UpdateProtocol.Hash(backup)!=p.OldSha256)
                                throw new InvalidOperationException("OTA_BACKUP_INVALID");
                            File.Replace(backup,target,null);
                            if(UpdateProtocol.Hash(target)!=p.OldSha256)throw new InvalidOperationException("OTA_ROLLBACK_VERIFY");
                        }
                        UpdateProtocol.Log("OTA_ROLLBACK_PASS");
                        result=2;
                    }finally{if(File.Exists(staged))File.Delete(staged);}
                }finally{app.ReleaseMutex();}
            }
            Process.Start(new ProcessStartInfo{FileName=target,WorkingDirectory=Path.GetDirectoryName(target),UseShellExecute=false});
            return result;
        }
        private static bool SelfTest(string exe){
            using(var p=Process.Start(new ProcessStartInfo{FileName=exe,Arguments="--self-test",UseShellExecute=false,CreateNoWindow=true})){
                if(p==null)return false;
                if(!p.WaitForExit(30000)){p.Kill();p.WaitForExit();return false;}
                return p.ExitCode==0;
            }
        }
    }
}
