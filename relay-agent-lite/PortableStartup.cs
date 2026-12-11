using System;
using System.Reflection;
using Microsoft.Win32;

namespace SupraAgentLite {
    // Portable opt-in only: no setup, service, task or administrator rights.
    internal static class PortableStartup {
        private const string RunKey=@"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string Name="SUPRA Agent Lite";
        private static string Command=>"\""+Assembly.GetExecutingAssembly().Location+"\" --autostart";
        internal static bool Enabled(){
            using(var key=Registry.CurrentUser.OpenSubKey(RunKey)){
                return string.Equals(key?.GetValue(Name) as string,Command,StringComparison.OrdinalIgnoreCase);
            }
        }
        internal static void Set(bool enabled){
            using(var key=Registry.CurrentUser.CreateSubKey(RunKey)){
                if(key==null)throw new InvalidOperationException("STARTUP_REGISTRY_UNAVAILABLE");
                if(enabled)key.SetValue(Name,Command,RegistryValueKind.String);
                else key.DeleteValue(Name,false);
            }
        }
    }
}
