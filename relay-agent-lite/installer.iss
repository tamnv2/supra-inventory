#define AppVersion "1.0.0"
[Setup]
AppId=SUPRA.Agent.Lite
AppName=SUPRA Agent Lite
AppVersion={#AppVersion}
DefaultDirName={localappdata}\SUPRA Agent Lite\App
DefaultGroupName=SUPRA Agent Lite
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=dist
OutputBaseFilename=SUPRA.Agent.Lite.Setup.1.0.0
Compression=lzma2
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
UninstallDisplayIcon={app}\SUPRA.Agent.Lite.exe
[Files]
Source: "bin\Release\net48\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "*.pdb"
[Icons]
Name: "{group}\SUPRA Agent Lite"; Filename: "{app}\SUPRA.Agent.Lite.exe"
[Run]
Filename: "{app}\SUPRA.Agent.Lite.exe"; Description: "Mở SUPRA Agent Lite"; Flags: postinstall nowait skipifsilent
