#!/usr/bin/env python3
"""D156 schedule convergence and Picker reporting-default safety guard."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

def read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")

def require(text: str, marker: str, reason: str) -> None:
    if marker not in text:
        raise SystemExit(f"D156 guard: missing {reason}: {marker}")

def forbid(text: str, marker: str, reason: str) -> None:
    if marker in text:
        raise SystemExit(f"D156 guard: forbidden {reason}: {marker}")

core = read("service/src/core.ts")
business = read("service/src/business-api.ts")
projection = read("service/src/firestore-projection.ts")
users_core = read("service/src/user-management-core.ts")
notifications = read("service/src/notifications-core.ts")
operational = read("service/src/operational-v2-core.ts")
read_model = read("service/src/read-model-core.ts")
web = read("web/src/operational-app.ts")
android_api = read("android/app/src/main/java/cd/cc/supra/inventory/beta/InventoryApi.kt")
main_activity = read("android/app/src/main/java/cd/cc/supra/inventory/beta/MainActivity.kt")
picker = read("android/app/src/main/java/cd/cc/supra/inventory/beta/PickerController.kt")
agent_version = read("relay-agent/VERSION").strip()

require(core, "const SCHEMA_VERSION = 17;", "schema17 D161 capability-revision migration target")
require(core, "shortage_reporting_enabled INTEGER NOT NULL DEFAULT 0", "clean-install reporting default off")
require(core, "d156_reporting_default_off_applied", "one-time existing Picker migration marker")
require(core, "SELECT value FROM schema_meta WHERE key = 'd156_reporting_default_off_applied'", "D161 structural D156 marker survives runtime reset")
require(core, "shortage_reporting_revision INTEGER NOT NULL DEFAULT 0", "D161 monotonic reporting capability revision")
require(core, "UPDATE users SET shortage_reporting_enabled = 0", "existing Picker default-off migration")
require(core, "scheduleRecoveryInFlight", "single in-flight schedule recovery")
require(core, "this.nextScheduleRecoveryAt = now + 10_000;", "global 10-second exact-read throttle")
require(core, '"/notifications/alert-window/reconcile"', "recovery endpoint")
require(core, '"D156_EXACT_RECOVERY"', "recovery realtime source marker")

require(projection, "readOperatingScheduleProjectionExact", "exact Firestore schedule read")
require(projection, 'documentUrl(env, "relay_poc_coordination", "operating_schedule")', "exact schedule document path")
require(projection, "cachedDatastoreToken", "bounded datastore token reuse")
# D156 protects schedule reads, not the two already-released, bounded Lite queries.
# Pin the exact caller, collection, filters, and limit; any new or modified
# runQuery remains denied until separately reviewed. No runtime source changes.
allowed_lite_queries = (
    "export async function readLiteSessionRoster(env:ProjectionWriteEnv) {\n  const token=await accessToken(env);\n  const endpoint=\"https://firestore.googleapis.com/v1/projects/\"+encodeURIComponent(env.FIREBASE_PROJECT_ID)+\"/databases/(default)/documents:runQuery\";\n  const path=\"agent_instance_id\";\n  const result=await fetch(endpoint,{method:\"POST\",headers:{authorization:\"Bearer \"+token,\"content-type\":\"application/json\",accept:\"application/json\"},\n    body:JSON.stringify({structuredQuery:{\n      from:[{collectionId:\"relay_poc_agent_sessions\"}],\n      select:{fields:[\"agent_instance_id\",\"agent_admin_user_id\",\"machine\",\"claimed_at_ms\"].map(fieldPath=>({fieldPath}))},\n      where:{compositeFilter:{op:\"AND\",filters:[\n        {fieldFilter:{field:{fieldPath:path},op:\"GREATER_THAN_OR_EQUAL\",value:{stringValue:\"lite-\"}}},\n        {fieldFilter:{field:{fieldPath:path},op:\"LESS_THAN\",value:{stringValue:\"lite.\"}}}\n      ]}},limit:101\n    }})});",
    "    async lockedPickers(actor:AgentLiteRelayActor){\n      if(!valid(actor))return {status:\"INVALID\",rows:[]};\n      return withTransaction(async(tx,headers)=>{\n        const [session]=await read(tx,headers,[name(\"relay_poc_agent_sessions\",actor.uid)]);\n        if(!current(session,actor))return {status:\"SESSION_REPLACED\",rows:[]};\n        const response=await fetch(endpoint+\":runQuery\",{method:\"POST\",headers,body:JSON.stringify({\n          transaction:tx,structuredQuery:{from:[{collectionId:\"relay_poc_rate_limits\"}],\n          where:{fieldFilter:{field:{fieldPath:\"locked_until_ms\"},op:\"GREATER_THAN\",value:{integerValue:String(Date.now())}}},\n          limit:101}})});",
)
remaining_projection = projection
for query in allowed_lite_queries:
    if remaining_projection.count(query) > 1:
        raise SystemExit("D156 guard: duplicate approved non-schedule query")
    remaining_projection = remaining_projection.replace(query, "", 1)
forbid(remaining_projection, "runQuery", "schedule or unreviewed collection query")
forbid(projection, "OperatingScheduleListener", "new schedule listener")

if 'corePost(env, "/notifications/prepare"' in business:
    background = read("service/src/d173-background-core.ts")
    dispatch = background.split('url.pathname === "/notifications/prepare"', 1)[1].split('url.pathname === "/notifications/delivery-complete"', 1)[0]
    require(dispatch, "await context.reconcileOperatingSchedule();", "fused FCM exact schedule recovery")
    require(dispatch, "if (readAndroidAlertWindow(state).is_open !== true)", "fused FCM fail-closed schedule gate")
    require(dispatch, 'internal("/notifications/targets", body)', "same-invocation FCM target selection")
    if not dispatch.index("await context.reconcileOperatingSchedule();") < dispatch.index("readAndroidAlertWindow(state)") < dispatch.index('internal("/notifications/targets", body)'):
        raise SystemExit("D156 guard: fused FCM must reconcile and check open before reading recipients")
    require(core, "reconcileOperatingSchedule: () => this.reconcileOperatingScheduleExactIfClosed()", "real Core schedule callback wiring")
    send = business.split("function scheduleFcm(", 1)[1].split("function scheduleCatalogRefreshFcm(", 1)[0]
    require(send, "if (dispatch.is_open !== true) return;", "Worker consumes fail-closed fused FCM decision")
    mutation = core.split("private async d171ShortageMutation(", 1)[1].split("private authorizedOperationalResponse(", 1)[0]
    require(mutation, 'get("x-supra-session-channel")', "Android mutation channel")
    require(mutation, "await this.reconcileOperatingScheduleExactIfClosed();", "Android mutation exact recovery")
    require(mutation, "if (readAndroidAlertWindow(this.state).is_open !== true)", "Android mutation schedule rejection")
    management = core.split('url.pathname.startsWith("/authorized/business/admin/")', 1)[1].split("// E049:", 1)[0]
    shift = management.split('if (operation === "alert-window")', 1)[1]
    require(shift, "await this.reconcileOperatingScheduleExactIfClosed();", "Web shift read exact recovery")
    require(shift, "return response(readAndroidAlertWindow(this.state));", "Web shift authoritative schedule response")
    require(business, '"alert-window": []', "Worker routes Web shift through authorized fused read")
else:
    if business.count('"/notifications/alert-window/reconcile"') < 3:
        raise SystemExit("D156 guard: Android mutation, result FCM and Web shift read must all use schedule reconcile")
require(business, "05:45–22:15", "D161 relay technical window copy")

require(web, 'else if (activeSection === "shift" && rolePickPackManage()) await loadShiftOperations();', "Web shift realtime reconcile")
require(read_model, '"PICKPACK_ADMIN"', "Pick Pack Admin realtime role support")
require(read_model, "role:(PICKER|REPORTER|ADMIN|PICKPACK_ADMIN|ROOT)", "Pick Pack Admin realtime tag support")

require(main_activity, "operatingScheduleReceiver", "active Android schedule receiver")
require(main_activity, "ACTION_OPERATING_SCHEDULE_CHANGED", "Android schedule broadcast action")
require(main_activity, "pickerController?.applyOperatingScheduleState(open)", "Android schedule UI application")
require(picker, "private var operatingWindowOpen", "Picker local schedule state")
require(picker, "shortageReportingEnabled && operatingWindowOpen", "Báo hàng button schedule gate")
require(picker, "if (!operatingWindowOpen)", "Báo hàng submit schedule gate")

require(android_api, "val shortageReportingEnabled: Boolean = false", "Android fail-closed reporting default")
require(android_api, "parseCapabilityBoolean", "D161 Android robust reporting boolean parser")
require(android_api, "shortageReportingRevision", "D161 Android reporting revision authority")
require(android_api, "same revision conflict: fail closed", "D161 same-revision conflict fail closed")
require(users_core, "?, NULL, ?, ?, ?, 1, 'PICKER'", "D166 newly created HR Picker reporting default ON")
forbid(users_core, "?, NULL, ?, ?, ?, 0, 'PICKER'", "D156 retired future Picker default OFF")
require(users_core, 'reporting_capability_policy: "PRESERVE_EXISTING__NEW_PICKER_ENABLED_D166"', "D166 HR only-newly-created reporting capability")
require(users_core, "const pickerByCode = new Map(existing.filter((u) => u.role === \"PICKER\"", "HR existing accounts matched before insert")
require(notifications, "COALESCE(shortage_reporting_enabled, 0)", "notification eligibility fail closed")
require(operational, "COALESCE(u.shortage_reporting_enabled, 0)", "realtime result eligibility fail closed")

if not agent_version.isdigit() or int(agent_version) < 90:
    raise SystemExit(f"D156 guard: Agent must retain or advance the accepted v90 baseline, got {agent_version!r}")

for text, name in [(core, "core"), (business, "business"), (web, "web"), (main_activity, "Android")]:
    forbid(text, "D156_POLL", f"new D156 polling cadence in {name}")
    forbid(text, "D156_CRON", f"new D156 cron cadence in {name}")

print("D156 schedule convergence/reporting-default guard PASS")
