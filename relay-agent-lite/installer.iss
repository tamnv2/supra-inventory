#ifndef AppVersion
#define AppVersion "1.0.0"
#endif
[Setup]
AppId=SUPRA.Agent.Lite
AppName=SUPRA Agent Lite
AppVersion={#AppVersion}
DefaultDirName={localappdata}\SUPRA Agent Lite\App
DisableDirPage=yes
DefaultGroupName=SUPRA Agent Lite
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=dist
OutputBaseFilename=SUPRA.Agent.Lite.Setup.{#AppVersion}
Compression=lzma2
SolidCompression=yes
CloseApplications=no
AppMutex=Local\SUPRA.Agent.Lite.v1
RestartApplications=no
UninstallDisplayIcon={app}\SUPRA.Agent.Lite.exe
[Files]
Source: "bin\Release\net48\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "*.pdb,grpc_csharp_ext.x86.dll,libgrpc_csharp_ext.x64.dylib,libgrpc_csharp_ext.x64.so"
[Icons]
Name: "{group}\SUPRA Agent Lite"; Filename: "{app}\SUPRA.Agent.Lite.exe"
[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "SUPRA Agent Lite"; ValueData: """{app}\SUPRA.Agent.Lite.exe"" --autostart"; Flags: uninsdeletevalue
[Run]
Filename: "{app}\SUPRA.Agent.Lite.exe"; Description: "Mở SUPRA Agent Lite"; Flags: postinstall nowait skipifsilent
