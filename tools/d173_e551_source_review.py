"""Scope-only verification for Agent v202. No release authority."""
import json, os, pathlib, subprocess

def read(p):
    return pathlib.Path(p).read_text(encoding="utf-8")

def require(cond, message):
    if not cond:
        raise SystemExit("E551_SOURCE_DENIED: " + message)

def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()

event = json.loads(read(os.environ["GITHUB_EVENT_PATH"]))
pr = event["pull_request"]
require(pr["number"] == 1089 and pr["head"]["ref"] == "fix/d173-e551-agent203-vps-auth" and
        pr["head"]["repo"]["full_name"] == "tamnv2/supra-inventory" and pr["base"]["ref"] == "main", "PR")
require(pr["base"]["sha"] == "f36df74d83accde3231e3be81bc597912cdf0330", "base")
head = git("rev-parse", "HEAD")
if head != pr["head"]["sha"]:
    require("--ci-merge" in __import__("sys").argv and os.environ.get("GITHUB_EVENT_NAME") == "pull_request" and
            git("rev-parse","HEAD^1") == pr["base"]["sha"] and git("rev-parse","HEAD^2") == pr["head"]["sha"] and
            git("rev-parse","HEAD^{tree}") == git("rev-parse","HEAD^2^{tree}"), "CI synthetic merge source")

allowed = set([
    ".github/workflows/d173-e175-source.yml",
    ".github/workflows/d173-e541-agent-lite-native.yml",
    ".github/workflows/d173-e541-agent-lite.yml",
    ".github/workflows/d173-e551-hy1.yml",
    ".github/workflows/deploy-beta.yml",
    ".github/workflows/verify-relay-agent.yml",
    "docs/OWNER_DECISIONS.md",
    "docs/specs/AUTH_RBAC.md",
    "docs/specs/ROLE_WORKFLOWS.md",
    "ops/authority-manifest.json",
    "ops/change-continuity/D173.json",
    "ops/current-context.json",
    "ops/project-scope.json",
    "ops/project-state.json",
    "ops/resource-registry.json",
    "relay-agent/AgentConfig.cs",
    "relay-agent/D165PrivilegedAuth.cs",
    "relay-agent/D173E551Hy1Mode.cs",
    "relay-agent/D173E551Hy1Queue.cs",
    "relay-agent/Hy1PicklistClient.cs",
    "relay-agent/Program.cs",
    "relay-agent/SupraInventoryRelayAgent.csproj",
    "relay-agent/VERSION",
    "service/src/index.ts",
    "service/src/privileged-auth-core.ts",
    "service/src/privileged-auth.ts",
    "service/src/vps-totp.ts",
    "tests/Hy1Offline.cs",
    "tests/d169-vps-otp-only.test.mjs",
    "tests/d173-e175-unified-network.test.mjs",
    "tests/vps-totp-offline.test.mjs",
    "tests/d173-no-reply-otp.test.mjs",
    ".github/workflows/d173-e127-source.yml",
    ".github/workflows/pda-manager-relay-ci.yml",
    "tools/d173_e097_startup_regression.mjs",
    "tools/d173_e551_source_review.py"
])
changed = set(git("diff", "--no-renames", "--name-only", pr["base"]["sha"], "HEAD").splitlines())
require(changed == allowed, "scope: " + str(sorted(changed ^ allowed)))
state = json.loads(read("ops/project-state.json"))["d173_e551_hy1"]
require(state["pr"] == 1089 and state["owner_code_approved"] is True and
        state["owner_release_approved"] is True and state["owner_worker_approved"] is True and state["owner_pass"] is False and state["field_pass"] is False and state["target_version"] == 203, "authorization")
require(read("relay-agent/VERSION").strip()=="203" and "AgentBuild = 203;" in read("relay-agent/AgentConfig.cs"), "version")
require("VerifyPrimaryBeforeMutation" in read("relay-agent/D173E551Hy1Queue.cs") and
        "FirestoreVpsReclaim.IsVps(actor) || FirestoreVpsReclaim.IsOwner(actor)" in read("relay-agent/D173E551Hy1Mode.cs"), "identity/fence")
client = read("relay-agent/Hy1PicklistClient.cs")
validate = client.split("internal void Validate(int timeoutMs=15000)", 1)[1].split("internal sealed class Failure", 1)[0]
require('const string SessionPath = "/api/v1/warehouse/zones";' in client and
        'CheckSession(Send(SessionPath,"",null,null,true,timeoutMs))' in validate and
        all(x not in validate for x in ("ReadPage(", "DecodePage(", "ListPath", "PostPath")), "independent session")
require("E551_NAMED_OPERATORS_HY1_VALIDATE_BY_ZONES_GET_ONLY" in read("ops/project-scope.json"), "probe scope")
require("day.AddDays(-7)" in client and "now.ToOffset(TimeSpan.FromHours(7))" in client and
        "Hy1Snapshot" in client and "expires=now.AddSeconds(30)" in client, "confirmed filter and bounded snapshot")
queue = read("relay-agent/D173E551Hy1Queue.cs")
require("client.Lookup(current,true,remaining)" in queue and "ResetApiMisses" in queue and
        'Count(picker,"rejected",code,at)>=2' in queue and 'Note(picker,"done",code,work.RequestId,at)>=3' in queue, "refresh and spam guard")
require("f.HttpCode==401" in client and "if (Unauthorized(error)) Expired=true" in client and
        "if (!Suspected) return false;" in client and "RetryRead(error)" in queue and
        'response.Headers["Retry-After"]' in client, "verified expiry and transient recovery")
require("ApiDown(" not in queue and "if (!ApiCurrent(client) || !client.Recovery.Expired) return;" in queue and
        queue.index("EnsureD128BrowserReadyPath(true)") < queue.index("E278AlertApiExpiry(localReady)") < queue.index("_apiMode=false") and
        "ApiUnknownAckSafe()" in queue and "IsRecentTerminalRequest(pair.Key)" in queue and
        "if (_apiUncertain.Contains(code))" in queue, "local first and uncertain mutation fences")
require(queue.count("IsHy1Operator(actor)") == 2 and "FirestoreVpsReclaim.IsVps(actor)" not in queue, "named operator mutation/read gate")
require("RenderApiStatus()" in read("relay-agent/Program.cs") and "Hy1UiStatus.Role" in read("relay-agent/D173E551Hy1Mode.cs"), "same-coordinator status")
auth = read("service/src/privileged-auth.ts")
worker = read("service/src/index.ts")
require('privilegedLoginName(user) !== "vps" && isEmergencyPrivilegedProof(value)' in auth and
        "decodeVpsTotpSecret(env.VPS_TOTP_SECRET)" in auth and "privileged-auth/vps-totp-consume" in auth and
        worker.count("await verifyPrivilegedAgentProof(") == 2, "secret-backed exact Agent-only TOTP")
require("next_code_sent:verified.next_code_sent" in worker and "retryVpsOtpMail(error)" in auth and
        'stored.correlation_id' in auth and "D165ReportNextOtp" in read("relay-agent/D165PrivilegedAuth.cs"), "OTP delivery transparency")
print("E551_SOURCE_SCOPE_PASS_NO_RELEASE")

if "--compare" in __import__("sys").argv:
    import tempfile
    from d173_e541_baseline_failure_review import COMMANDS, signature
    base = pr["base"]["sha"]
    with tempfile.TemporaryDirectory() as temp:
        tree = pathlib.Path(temp) / "base"
        git("worktree", "add", "--detach", str(tree), base)
        try:
            for name in ("D169 Agent Web Tab Canary Guard", "D173 E084 Agent153 Usage/Sidebar safety",
                         "D173 E192 Agent187 protected release"):
                command = COMMANDS[name]
                old, new = signature(command, tree), signature(command, pathlib.Path.cwd())
                require(old == new and not old.get("unclassified"), "changed failure: " + name)
                print(name, "INHERITED_FAIL" if old["status"] else "BOTH_PASS")
            p = ".github/workflows/verify-d173-e149-agent170.yml"
            require(read(p) == (tree / p).read_text(encoding="utf-8"), "E149 changed")
            require("Unapproved version for E149/E152" in read(p) and
                    all(('"$version" = "' + v + '"') not in read(p) for v in ["199","200","201","202","203"]), "E149 scope")
            print("E149 historical allowlist excludes v199 through v202. No release.")
        finally:
            git("worktree","remove","--force",str(tree))
