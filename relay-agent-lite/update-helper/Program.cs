using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

namespace SupraAgentLite {
    internal static class UpdateHelper {
        private static int Main(){
            using(var mutex=new Mutex(true,@"Local\SUPRA.Agent.Lite.Update.v1",out var first)){
                if(!first)return 8;
                try{return Apply();}
                catch(Exception e){UpdateProtocol.Log("UPDATE_FAILED_"+e.GetType().Name);return 1;}
            }
        }
        private static int Apply(){
            UpdateProtocol.Log("OTA_START");
            var p=UpdateProtocol.Load();
            if(p==null||!UpdateProtocol.ValidVersion(p.Version)||!UpdateProtocol.Verify(UpdateProtocol.InstallerPath(p.Version),p.Size,p.Sha256))
                throw new InvalidOperationException("OTA_PLAN_INVALID");
            // Consume plan before changing files. Old process identity guards PID reuse.
            File.Delete(UpdateProtocol.PlanPath);
            try{
                using(var parent=Process.GetProcessById(p.ParentPid)){
                    if(parent.StartTime.ToUniversalTime().Ticks==p.ParentStartUtcTicks&&!parent.WaitForExit(30000))
                        throw new InvalidOperationException("OTA_PARENT_ACTIVE");
                }
            }catch(ArgumentException){}
            UpdateProtocol.Log("OTA_PARENT_EXITED");
            var dir=UpdateProtocol.AppDir;var exe=Path.Combine(dir,UpdateProtocol.ExeName);
            if(Version.Parse(p.Version)<=UpdateProtocol.InstalledVersion()||UpdateProtocol.Reparse(dir))throw new InvalidOperationException("OTA_TARGET_INVALID");
            var backup=Path.Combine(UpdateProtocol.ProductRoot,"App.rollback-"+Guid.NewGuid().ToString("N"));
            CopyTree(dir,backup);var oldHash=UpdateProtocol.Hash(exe);
            if(UpdateProtocol.Hash(Path.Combine(backup,UpdateProtocol.ExeName))!=oldHash)throw new InvalidOperationException("OTA_BACKUP_INVALID");
            UpdateProtocol.Log("OTA_BACKUP_VERIFIED");
            bool installed=false;
            try{
                // Do not call CreateProcess on malformed binaries: Windows may
                // display a blocking executable-format or compatibility dialog.
                if(!UpdateProtocol.IsPortableExecutable(UpdateProtocol.InstallerPath(p.Version)))
                    throw new InvalidDataException("OTA_INSTALLER_FORMAT_INVALID");
                using(var installer=Process.Start(new ProcessStartInfo{FileName=UpdateProtocol.InstallerPath(p.Version),
                    Arguments="/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCLOSEAPPLICATIONS /DIR=\""+dir+"\" /LOG=\""+Path.Combine(UpdateProtocol.Updates,"installer.log")+"\"",UseShellExecute=false})){
                    if(installer==null)throw new InvalidOperationException("OTA_INSTALL_START");
                    UpdateProtocol.Log("OTA_INSTALLER_STARTED");
                    if(!installer.WaitForExit(90000)){
                        // Do not roll back a directory while setup could still be writing.
                        UpdateProtocol.Log("OTA_INSTALLER_TIMEOUT_BACKUP_RETAINED");return 3;
                    }
                    UpdateProtocol.Log("OTA_INSTALLER_EXIT_"+installer.ExitCode);
                    installed=installer.ExitCode==0&&UpdateProtocol.InstalledVersion()==Version.Parse(p.Version);
                }
            }catch(Exception e){UpdateProtocol.Log("INSTALL_FAILED_"+e.GetType().Name);}
            if(!installed){
                var failed=Path.Combine(UpdateProtocol.ProductRoot,"App.failed-"+Guid.NewGuid().ToString("N"));
                if(Directory.Exists(dir))Directory.Move(dir,failed);
                Directory.Move(backup,dir);
                if(UpdateProtocol.Hash(exe)!=oldHash)throw new InvalidOperationException("OTA_ROLLBACK_VERIFY");
                UpdateProtocol.Log("OTA_ROLLBACK_PASS");Restart(exe);return 2;
            }
            try{Directory.Delete(backup,true);}catch{UpdateProtocol.Log("OTA_BACKUP_RETAINED");}
            UpdateProtocol.Log("OTA_APPLY_PASS");Restart(exe);return 0;
        }
        private static void CopyTree(string from,string to){
            if(UpdateProtocol.Reparse(from))throw new InvalidOperationException("OTA_REPARSE_DENIED");
            Directory.CreateDirectory(to);
            foreach(var file in Directory.GetFiles(from)){
                if(UpdateProtocol.Reparse(file))throw new InvalidOperationException("OTA_REPARSE_DENIED");
                File.Copy(file,Path.Combine(to,Path.GetFileName(file)));
            }
            foreach(var child in Directory.GetDirectories(from))CopyTree(child,Path.Combine(to,Path.GetFileName(child)));
        }
        private static void Restart(string exe){Process.Start(new ProcessStartInfo{FileName=exe,WorkingDirectory=Path.GetDirectoryName(exe),UseShellExecute=false});}
    }
}
