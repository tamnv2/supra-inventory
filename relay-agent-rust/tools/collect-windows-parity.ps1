# D173 E518: actual isolated Windows evidence for hosted initial release.
# Full-client and physical FIELD coverage remain separate observations.
# No provider access, login, production installation, or release authorization.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{40}$')][string]$SourceSha,
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{40}$')][string]$BaseSha,
    [Parameter(Mandatory=$true)][long]$NativeRun,
    [Parameter(Mandatory=$true)][long]$OperationalRegressionRun,
    [Parameter(Mandatory=$true)][string]$AgentArtifactDirectory,
    [Parameter(Mandatory=$true)][string]$HostArtifactDirectory,
    [Parameter(Mandatory=$true)][string]$RuntimeArchive,
    [switch]$DisposableVm
)
$ErrorActionPreference = 'Stop'
if (-not $DisposableVm -or $NativeRun -le 0 -or $OperationalRegressionRun -le 0) {
    throw 'Approved disposable Windows VM and exact run IDs required'
}
$repo = Join-Path $PSScriptRoot '../..'
$head = (git -C $repo rev-parse HEAD)
if ($LASTEXITCODE -ne 0 -or $head -cne $SourceSha) { throw 'Exact checkout required' }
$dirty = (git -C $repo status --porcelain --untracked-files=no)
if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Clean tracked checkout required' }
$record = Get-Content -Raw (Join-Path $PSScriptRoot '../WINDOWS_PARITY_EVIDENCE.example.json') | ConvertFrom-Json
$record.source_head = $SourceSha
$record.base_sha = $BaseSha
$record.native_run = $NativeRun
$record.operational_regression_run = $OperationalRegressionRun
$record.provenance = 'CALLER_RECORDED_RUN_IDS__LOCAL_MANIFEST_AND_PIN_VALIDATION_ONLY'
$record.windows_version = [Environment]::OSVersion.Version.ToString()
$record | Add-Member -NotePropertyName full_operational_parity_verified -NotePropertyValue $false
$record | Add-Member -NotePropertyName full_mixed_fleet_verified -NotePropertyValue $false
$record | Add-Member -NotePropertyName scoped_checks -NotePropertyValue ([pscustomobject]@{
    native_ui_host = [pscustomobject]@{status='NOT RUN'; actual=$null; elapsed_ms=$null}
    winhttp_loopback_pac = [pscustomobject]@{status='NOT RUN'; actual=$null; elapsed_ms=$null; failure_stage=$null; win32_error=$null; pac_fetch_count=$null; proxy_ok_count=$null; proxy_407_count=$null; direct_connections=$null; proxy_access_type=$null; proxy_route_matches=$null; proxy_bypass_empty=$null}
})

function Get-VerifiedHash([string]$Directory,[string]$Name) {
    $manifest = (Get-Content -Raw -LiteralPath (Join-Path $Directory 'SHA256SUMS.txt')).Trim()
    $pattern = '^([0-9a-fA-F]{64})\s+\*?' + [regex]::Escape($Name) + '$'
    if ($manifest -notmatch $pattern) { throw 'Artifact manifest mismatch' }
    $expected = $Matches[1].ToLowerInvariant()
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Directory $Name)).Hash.ToLowerInvariant()
    if ($actual -cne $expected) { throw 'Artifact digest mismatch' }
    return $actual
}
function Invoke-Smoke([string]$Exe,[string]$Argument,[int]$TimeoutMs,$Observation) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $process = $null
    try {
        $process = Start-Process -FilePath $Exe -ArgumentList $Argument -WorkingDirectory (Split-Path -Parent $Exe) -PassThru
        if (-not $process.WaitForExit($TimeoutMs)) {
            try { $process.Kill() } catch {}
            $Observation.actual = 'TIMEOUT'
            throw 'Smoke timeout'
        }
        $Observation.exit_code = $process.ExitCode
        $Observation.actual = 'EXIT_' + $process.ExitCode
        if ($process.ExitCode -ne 0) { throw 'Smoke failed' }
        $Observation.status = 'PASS'
    } finally {
        $timer.Stop()
        $Observation.elapsed_ms = $timer.ElapsedMilliseconds
        if ($null -ne $process) { $process.Dispose() }
    }
}
# WinHTTP explicit PAC and named HTTP proxy on loopback; origin sentinel on a runner-owned IPv4.
# No system proxy/PAC, trust store, firewall, or provider modifications.
function Invoke-LocalWinHttpPac($Observation) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    try {
        Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Sockets;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class E517LocalWinHttp {
    [StructLayout(LayoutKind.Sequential)]
    private struct AutoProxy {
        public uint flags, detect;
        public IntPtr config, reserved;
        public uint reserved2;
        public int autoLogon;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProxyInfo { public uint access; public IntPtr proxy,bypass; }
    [DllImport("winhttp.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern IntPtr WinHttpOpen(string agent,uint access,string proxy,string bypass,uint flags);
    [DllImport("winhttp.dll",SetLastError=true)]
    private static extern bool WinHttpSetTimeouts(IntPtr h,int resolve,int connect,int send,int receive);
    [DllImport("winhttp.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern bool WinHttpGetProxyForUrl(IntPtr h,string url,ref AutoProxy options,out ProxyInfo info);
    [DllImport("winhttp.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern IntPtr WinHttpConnect(IntPtr h,string host,ushort port,uint reserved);
    [DllImport("winhttp.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern IntPtr WinHttpOpenRequest(IntPtr h,string method,string path,string version,IntPtr referer,IntPtr accept,uint flags);
    [DllImport("winhttp.dll",SetLastError=true)]
    private static extern bool WinHttpSetOption(IntPtr h,uint option,ref uint value,uint len);
    [DllImport("winhttp.dll",SetLastError=true)]
    private static extern bool WinHttpSetOption(IntPtr h,uint option,ref ProxyInfo value,uint len);
    [DllImport("winhttp.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern bool WinHttpSendRequest(IntPtr h,string headers,uint headerLen,IntPtr optional,uint optionalLen,uint totalLen,UIntPtr context);
    [DllImport("winhttp.dll",SetLastError=true)]
    private static extern bool WinHttpReceiveResponse(IntPtr h,IntPtr reserved);
    [DllImport("winhttp.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern bool WinHttpQueryHeaders(IntPtr h,uint level,IntPtr name,out uint result,ref uint size,IntPtr index);
    [DllImport("winhttp.dll")] private static extern bool WinHttpCloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr p);
    [DllImport("user32.dll")] private static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    // Fixed stage labels and numeric error only: never expose raw proxy/HTTP data.
    public static string Stage { get; private set; } = "INITIALIZE";
    public static int NativeError { get; private set; }
    public static int PacFetchCount { get; private set; }
    public static int ProxyOkCount { get; private set; }
    public static int Proxy407Count { get; private set; }
    public static int DirectConnections { get; private set; }
    public static uint ProxyAccessType { get; private set; }
    public static bool ProxyRouteMatches { get; private set; }
    public static bool ProxyBypassEmpty { get; private set; }
    // Only normalize a single HTTP proxy authority. Never accept a list,
    // DIRECT fallback, other schemes, credentials, or a different port.
    private static string NormalizeProxy(string raw) {
        if(raw==null)return null;
        string route=raw.Trim();
        if(route.StartsWith("PROXY ",StringComparison.OrdinalIgnoreCase))
            route=route.Substring(6).Trim();
        else if(route.StartsWith("http=",StringComparison.OrdinalIgnoreCase))
            route=route.Substring(5).Trim();
        if(route.StartsWith("http://",StringComparison.OrdinalIgnoreCase))
            route=route.Substring(7);
        return route;
    }
    private static void CheckRouteNormalization() {
        const string expected="127.0.0.1:12345";
        Assert(NormalizeProxy(expected)==expected,"PAC_NORMALIZE_BARE");
        Assert(NormalizeProxy("  pRoXy   "+expected+"  ")==expected,"PAC_NORMALIZE_PREFIX");
        Assert(NormalizeProxy("http="+expected)==expected,"PAC_NORMALIZE_HTTP");
        Assert(NormalizeProxy("http://"+expected)==expected,"PAC_NORMALIZE_URI");
        foreach(string invalid in new string[]{null,"","DIRECT","PROXY "+expected+"; DIRECT",
            "PROXY 127.0.0.1:12346","SOCKS "+expected,"https://"+expected,
            "http=evil@"+expected,expected+";"+expected})
            Assert(NormalizeProxy(invalid)!=expected,"PAC_NORMALIZE_REJECT");
    }
    private static void Check(bool ok,string stage) {
        int err=Marshal.GetLastWin32Error();
        if(!ok) { Stage=stage; NativeError=err; throw new InvalidOperationException("WinHTTP fixture native failure"); }
    }
    private static void Assert(bool ok,string stage) {
        if(!ok) { Stage=stage; NativeError=0; throw new InvalidOperationException("WinHTTP fixture assertion failure"); }
    }
    public static uint Dpi() {
        IntPtr prior=SetThreadDpiAwarenessContext(new IntPtr(-4));
        Check(prior!=IntPtr.Zero,"DPI context");
        try { uint dpi=GetDpiForSystem(); Check(dpi>0,"DPI"); return dpi; }
        finally { SetThreadDpiAwarenessContext(prior); }
    }
    private sealed class Fixture : IDisposable {
        private readonly TcpListener listener=new TcpListener(IPAddress.Loopback,0);
        private readonly Thread worker;
        private volatile bool stopped;
        private int pac,ok,challenge,invalid;
        internal int Port {get;private set;}
        private readonly string targetHost;
        private readonly int targetPort;
        private readonly bool pacOnly;
        private readonly int proxyPort;
        internal Fixture(string targetHost,int targetPort,bool pacOnly,int proxyPort) {
            this.targetHost=targetHost;this.targetPort=targetPort;this.pacOnly=pacOnly;this.proxyPort=proxyPort;
            listener.Start(); Port=((IPEndPoint)listener.LocalEndpoint).Port;
            worker=new Thread(Serve);worker.IsBackground=true;worker.Start();
        }
        private void Serve() {
            while(!stopped) {
                try {
                    using(TcpClient c=listener.AcceptTcpClient()) {
                        c.ReceiveTimeout=2000;c.SendTimeout=5000;
                        using(NetworkStream stream=c.GetStream()) {
                            byte[] buf=new byte[16384];int n=0;
                            while(n<buf.Length) {
                                int b=stream.ReadByte();if(b<0)break;buf[n++]=(byte)b;
                                if(n>=4&&buf[n-4]==13&&buf[n-3]==10&&buf[n-2]==13&&buf[n-1]==10)break;
                            }
                            string request=Encoding.ASCII.GetString(buf,0,n);
                            if(n==0)continue; // an idle preconnection is not an HTTP request
                            string line=request.Split(new string[]{"\r\n"},StringSplitOptions.None)[0];
                            string[] parts=line.Split(' ');
                            string target=parts.Length==3 && parts[0]=="GET" &&
                                (parts[2]=="HTTP/1.0"||parts[2]=="HTTP/1.1") ? parts[1] : "";
                            string origin="http://"+targetHost+":"+targetPort;
                            string status="400 Bad Request",type="text/plain",body="",extra="";
                            bool credential=request.IndexOf("\r\nAuthorization:",StringComparison.OrdinalIgnoreCase)>=0||
                                request.IndexOf("\r\nProxy-Authorization:",StringComparison.OrdinalIgnoreCase)>=0;
                            if(!credential&&pacOnly&&target=="/e517.pac") {
                                status="200 OK";type="application/x-ns-proxy-autoconfig";
                                // A standard ASCII PAC script with explicit HTTP MIME
                                // and no DNS/network helper calls.
                                body="function FindProxyForURL(url, host) {\r\n"+
                                    "  if (host === \""+targetHost+"\") return \"PROXY 127.0.0.1:"+proxyPort+"\";\r\n"+
                                    "  return \"DIRECT\";\r\n}\r\n";
                                extra="Cache-Control: no-store, no-cache, must-revalidate\r\nPragma: no-cache\r\n";
                                Interlocked.Increment(ref pac);
                            } else if(!credential&&!pacOnly&&target==origin+"/e517-ok") {
                                status="200 OK";body="LOCAL_PROXY_OK";Interlocked.Increment(ref ok);
                            } else if(!credential&&!pacOnly&&target==origin+"/e517-challenge") {
                                status="407 Proxy Authentication Required";extra="Proxy-Authenticate: Basic realm=\"synthetic\"\r\n";
                                Interlocked.Increment(ref challenge);
                            } else Interlocked.Increment(ref invalid);
                            byte[] response=Encoding.ASCII.GetBytes("HTTP/1.1 "+status+"\r\nContent-Type: "+type+"\r\n"+extra+
                                "Content-Length: "+Encoding.ASCII.GetByteCount(body)+"\r\nConnection: close\r\n\r\n"+body);
                            stream.Write(response,0,response.Length);
                        }
                    }
                } catch(Exception) {if(!stopped)Interlocked.Increment(ref invalid);}
            }
        }
        internal int Pac {get{return Volatile.Read(ref pac);}}
        internal int Ok {get{return Volatile.Read(ref ok);}}
        internal int Challenge {get{return Volatile.Read(ref challenge);}}
        internal int Invalid {get{return Volatile.Read(ref invalid);}}
        public void Dispose() {
            stopped=true;listener.Stop();
            if(!worker.Join(6000))throw new InvalidOperationException("fixture shutdown");
        }
    }
    private static uint Request(string host,string proxy,ushort port,string path,string stage) {
        IntPtr s=IntPtr.Zero,c=IntPtr.Zero,q=IntPtr.Zero,proxyName=IntPtr.Zero;
        try {
            Stage=stage+"_OPEN";
            // No default/system proxy. For a resolved route, set the named
            // proxy on the request itself, as documented for WinHttpGetProxyForUrl.
            s=WinHttpOpen("SUPRA-E520-local-fixture",1,null,null,0);
            Check(s!=IntPtr.Zero,stage+"_OPEN");
            Check(WinHttpSetTimeouts(s,5000,5000,5000,5000),stage+"_TIMEOUTS");
            c=WinHttpConnect(s,host,port,0);Check(c!=IntPtr.Zero,stage+"_CONNECT");
            q=WinHttpOpenRequest(c,"GET",path,"HTTP/1.1",IntPtr.Zero,IntPtr.Zero,0);Check(q!=IntPtr.Zero,stage+"_REQUEST");
            if(proxy!=null) {
                proxyName=Marshal.StringToHGlobalUni(proxy);
                ProxyInfo route=new ProxyInfo{access=3,proxy=proxyName,bypass=IntPtr.Zero};
                Check(WinHttpSetOption(q,38,ref route,(uint)Marshal.SizeOf(typeof(ProxyInfo))),stage+"_SET_PROXY");
            }
            uint disable=2|4;Check(WinHttpSetOption(q,63,ref disable,4),stage+"_NO_REDIRECT_OR_AUTH");
            uint high=2;Check(WinHttpSetOption(q,77,ref high,4),stage+"_NO_AUTO_LOGON");
            Check(WinHttpSendRequest(q,null,0,IntPtr.Zero,0,0,UIntPtr.Zero),stage+"_SEND");
            Check(WinHttpReceiveResponse(q,IntPtr.Zero),stage+"_RECEIVE");
            uint size=4,status;Check(WinHttpQueryHeaders(q,19|0x20000000,IntPtr.Zero,out status,ref size,IntPtr.Zero),stage+"_STATUS");
            return status;
        } finally {
            if(q!=IntPtr.Zero)WinHttpCloseHandle(q);
            if(c!=IntPtr.Zero)WinHttpCloseHandle(c);
            if(s!=IntPtr.Zero)WinHttpCloseHandle(s);
            if(proxyName!=IntPtr.Zero)Marshal.FreeHGlobal(proxyName);
        }
    }
    private static TcpListener BindLocalOrigin() {
        // E519 proved WinHTTP bypasses a loopback origin despite a valid PAC
        // result. Select only an IPv4 already assigned to this running machine.
        // No DNS, address assignment, routing changes, or external endpoint.
        Stage="ORIGIN_BIND";
        foreach(var nic in NetworkInterface.GetAllNetworkInterfaces()) {
            if(nic.OperationalStatus!=OperationalStatus.Up)continue;
            foreach(var entry in nic.GetIPProperties().UnicastAddresses) {
                var ip=entry.Address;
                if(ip.AddressFamily!=AddressFamily.InterNetwork||IPAddress.IsLoopback(ip))continue;
                byte[] b=ip.GetAddressBytes();
                // A normal private hosted-runner interface is sufficient.
                bool privateIp=b[0]==10||(b[0]==172&&b[1]>=16&&b[1]<=31)||(b[0]==192&&b[1]==168);
                if(!privateIp)continue;
                var candidate=new TcpListener(ip,0);
                try {
                    candidate.ExclusiveAddressUse=true;
                    candidate.Start(4);
                    return candidate;
                } catch(SocketException) {candidate.Stop();}
            }
        }
        Assert(false,"ORIGIN_LOCAL_PRIVATE_IPV4_UNAVAILABLE");
        return null;
    }
    public static void Run() {
        CheckRouteNormalization();
        // Bind an exclusive passive origin sentinel on a runner-owned address.
        // It never serves HTTP; any direct connection is a test failure.
        // Both real HTTP responders (PAC and proxy) remain loopback-only.
        var origin=BindLocalOrigin();
        try {
            var endpoint=(IPEndPoint)origin.LocalEndpoint;
            string targetHost=endpoint.Address.ToString();
            ushort target=(ushort)endpoint.Port;
            using(var proxyServer=new Fixture(targetHost,target,false,0))
            using(var pacServer=new Fixture(targetHost,target,true,proxyServer.Port)) {
                IntPtr s=IntPtr.Zero;AutoProxy options=new AutoProxy();ProxyInfo info=new ProxyInfo();
                try {
                    // Confirm the local PAC HTTP endpoint using WinHTTP directly
                    // before asking the native PAC resolver to fetch/evaluate it.
                    Assert(Request("127.0.0.1",null,(ushort)pacServer.Port,"/e517.pac","PAC_HTTP")==200,"PAC_HTTP_200");
                    int initialPac=pacServer.Pac;
                    Stage="PAC_OPEN";
                    s=WinHttpOpen("SUPRA-E517-PAC",1,null,null,0);Check(s!=IntPtr.Zero,"PAC_OPEN");
                    Check(WinHttpSetTimeouts(s,5000,5000,5000,5000),"PAC_TIMEOUTS");
                    // CONFIG_URL | NO_CACHE_CLIENT | NO_CACHE_SVC.
                    // Use the supported native resolver path on current Windows,
                    // not the deprecated RUN_INPROCESS flag. No WPAD, system
                    // proxy fallback, or automatic credentials.
                    options.flags=0x00000002|0x00080000|0x00100000;
                    options.config=Marshal.StringToHGlobalUni("http://127.0.0.1:"+pacServer.Port+"/e517.pac");
                    Stage="PAC_RESOLVE";
                    // Resolve the same non-loopback, locally bound authority
                    // that the subsequent native proxy requests will target.
                    Check(WinHttpGetProxyForUrl(s,"http://"+targetHost+":"+target+"/e517-ok",ref options,out info),"PAC_RESOLVE");
                    string expected="127.0.0.1:"+proxyServer.Port;
                    string route=NormalizeProxy(Marshal.PtrToStringUni(info.proxy));
                    ProxyAccessType=info.access;
                    ProxyRouteMatches=String.Equals(route,expected,StringComparison.Ordinal);
                    ProxyBypassEmpty=String.IsNullOrWhiteSpace(Marshal.PtrToStringUni(info.bypass));
                    Assert(pacServer.Pac>initialPac,"PAC_RESOLVER_FETCH_NOT_OBSERVED");
                    Assert(info.access==3,"PAC_ACCESS_TYPE");
                    Assert(ProxyRouteMatches,"PAC_EXACT_PROXY");
                    Assert(ProxyBypassEmpty,"PAC_UNEXPECTED_BYPASS");
                    // Use the actual PAC-selected authority, not a hardcoded success route.
                    Assert(Request(targetHost,route,target,"/e517-ok","PROXY_OK")==200,"PROXY_HTTP_200");
                    Assert(!origin.Pending(),"DIRECT_ORIGIN_AFTER_200");
                    Assert(Request(targetHost,route,target,"/e517-challenge","PROXY_CHALLENGE")==407,"PROXY_HTTP_407");
                    Assert(!origin.Pending(),"DIRECT_ORIGIN_CONNECTION");
                    Assert(proxyServer.Ok==1&&proxyServer.Challenge==1&&proxyServer.Invalid==0&&pacServer.Invalid==0,"PROXY_REQUEST_COUNTS");
                    Stage="PASS";
                } finally {
                    PacFetchCount=pacServer.Pac;ProxyOkCount=proxyServer.Ok;Proxy407Count=proxyServer.Challenge;
                    DirectConnections=origin.Pending()?1:0;
                    if(info.proxy!=IntPtr.Zero)GlobalFree(info.proxy);
                    if(info.bypass!=IntPtr.Zero)GlobalFree(info.bypass);
                    if(options.config!=IntPtr.Zero)Marshal.FreeHGlobal(options.config);
                    if(s!=IntPtr.Zero)WinHttpCloseHandle(s);
                }
            }
        } finally {origin.Stop();}
    }
}
'@
        try {
            [E517LocalWinHttp]::Run()
            $Observation.actual = 'ACTUAL_WINHTTP_EXPLICIT_PAC_LOOPBACK_PROXY_200_407_NO_CREDENTIALS'
            $Observation.status = 'PASS'
        } finally {
            $Observation.pac_fetch_count = [E517LocalWinHttp]::PacFetchCount
            $Observation.proxy_ok_count = [E517LocalWinHttp]::ProxyOkCount
            $Observation.proxy_407_count = [E517LocalWinHttp]::Proxy407Count
            $Observation.direct_connections = [E517LocalWinHttp]::DirectConnections
            $Observation.proxy_access_type = [E517LocalWinHttp]::ProxyAccessType
            $Observation.proxy_route_matches = [E517LocalWinHttp]::ProxyRouteMatches
            $Observation.proxy_bypass_empty = [E517LocalWinHttp]::ProxyBypassEmpty
        }
        # DPI is an observed runner property only, not a prerequisite for PAC.
        try { $record.dpi_percent = [math]::Round(100 * [E517LocalWinHttp]::Dpi() / 96) } catch {}
    } catch {
        $Observation.status = 'FAIL'
        $Observation.actual = 'LOCAL_WINHTTP_PAC_OR_PROXY_FAILED'
        $Observation.failure_stage = 'FIXTURE_COMPILE_OR_INITIALIZATION'
        if ('E517LocalWinHttp' -as [type]) {
            $Observation.failure_stage = [E517LocalWinHttp]::Stage
            $Observation.win32_error = [E517LocalWinHttp]::NativeError
        }
        throw
    } finally {
        $timer.Stop()
        $Observation.elapsed_ms = $timer.ElapsedMilliseconds
    }
}

$phase = 'artifact_checksum'
$failed = $false
# Match the existing Rust offline_host_smoke admission boundary; do not weaken it.
$base = Join-Path ([IO.Path]::GetTempPath()) ('supra-rust-host-smoke-' + [guid]::NewGuid().ToString('N'))
$prior = $env:LOCALAPPDATA
try {
    $agentName = 'supra-agent-rust.exe'
    $hostName = 'supra-agent-webview2-host-rust.exe'
    $record.artifact_sha256.agent = Get-VerifiedHash $AgentArtifactDirectory $agentName
    $record.artifact_sha256.host = Get-VerifiedHash $HostArtifactDirectory $hostName
    $zip = (Resolve-Path -LiteralPath $RuntimeArchive).Path
    $record.artifact_sha256.fixed_runtime_archive = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
    if ($record.artifact_sha256.fixed_runtime_archive -cne 'f7f758131e025eb367b4e97bda59d4bf7f5506fcc703bf862d000daf25d45af2') { throw 'Unapproved fixed runtime archive' }
    $null = New-Item -ItemType Directory -Path $base
    $unpack = Join-Path $base 'unpack'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip,$unpack)
    $root = Join-Path $base 'SUPRA Inventory Agent Rust v2'
    $app = Join-Path $root 'App'
    $null = New-Item -ItemType Directory -Path $app -Force
    Move-Item -LiteralPath (Join-Path $unpack 'runtime') -Destination (Join-Path $root 'Runtime')
    if ((Get-AuthenticodeSignature -LiteralPath (Join-Path $root 'Runtime/msedgewebview2.exe')).Status -ne 'Valid') { throw 'Genuine fixed runtime required' }
    $installedAgent = Join-Path $app 'SUPRA.Inventory.Agent.Rust.exe'
    Copy-Item -LiteralPath (Join-Path $AgentArtifactDirectory $agentName) -Destination $installedAgent
    Copy-Item -LiteralPath (Join-Path $HostArtifactDirectory $hostName) -Destination (Join-Path $app 'SUPRA.Inventory.WebView2Host.Rust.exe')
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $installedAgent).Hash.ToLowerInvariant() -cne $record.artifact_sha256.agent -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $app 'SUPRA.Inventory.WebView2Host.Rust.exe')).Hash.ToLowerInvariant() -cne $record.artifact_sha256.host) { throw 'Staged artifact mismatch' }
    $record.scenarios.artifact_checksum.actual = 'LOCAL_MANIFESTS_AND_APPROVED_RUNTIME_MATCH'
    $record.scenarios.artifact_checksum.status = 'PASS'
    $env:LOCALAPPDATA = $base
    $phase = 'startup_smoke'
    Invoke-Smoke $installedAgent '--startup-smoke' 20000 $record.scenarios.startup_smoke
    $phase = 'offline_host_smoke'
    Invoke-Smoke $installedAgent '--offline-host-smoke' 150000 $record.scenarios.offline_host_smoke
    # Native HWND/minimize/tray-message/restore/close and real fixed Host.
    # This is not a full 3-DPI/theme comparison with v195.
    $record.scoped_checks.native_ui_host.status = 'PASS'
    $record.scoped_checks.native_ui_host.actual = 'NATIVE_HWND_TRAY_MESSAGE_AND_HOST_SMOKE_EXIT_0'
    $record.scoped_checks.native_ui_host.elapsed_ms = $record.scenarios.startup_smoke.elapsed_ms + $record.scenarios.offline_host_smoke.elapsed_ms
    $record.scenarios.ui.actual = 'SCOPED_NATIVE_UI_HOST_PASS__FULL_DPI_THEME_COMPARISON_NOT_RUN'
    $phase = 'proxy'
    # Browser smoke alone needs an isolated profile; use the normal runner
    # environment for the local PAC resolver, never a modified system proxy.
    $env:LOCALAPPDATA = $prior
    Invoke-LocalWinHttpPac $record.scoped_checks.winhttp_loopback_pac
    $record.scenarios.proxy.actual = 'SCOPED_WINHTTP_PAC_PROXY_PASS__AGENT_TLS_OFFICE_RECOVERY_NOT_RUN'
} catch {
    $failed = $true
    $observation = $record.scenarios.$phase
    $observation.status = 'FAIL'
    if ($phase -eq 'proxy') {
        $observation.actual = $record.scoped_checks.winhttp_loopback_pac.actual
        $observation.elapsed_ms = $record.scoped_checks.winhttp_loopback_pac.elapsed_ms
    } elseif ($null -eq $observation.actual) { $observation.actual = 'EXECUTION_OR_VALIDATION_FAILED' }
    $record.blockers += ('LOCAL_' + $phase.ToUpperInvariant() + '_FAILED')
} finally {
    $env:LOCALAPPDATA = $prior
    if (Test-Path -LiteralPath $base) {
        Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $base) {
            $failed = $true
            $record.blockers += 'ISOLATED_TEMP_CLEANUP_FAILED'
        }
    }
}
$record.blockers += 'FULL_UI_DPI_THEME_AGENT_PROXY_TLS_AND_AUTHENTICATED_MIXED_FLEET_NOT_ESTABLISHED_BY_THIS_COLLECTOR'
$record | ConvertTo-Json -Depth 12
if ($failed) { exit 1 }
