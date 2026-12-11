using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Web.Script.Serialization;

namespace SupraInventoryRelayAgent
{
    // D173: read-only Reporter projection, NEVER accepted as PickerPresenceView.
    internal sealed class ReporterOnlineView
    {
        internal string EmployeeCode;
        internal string DisplayName;
        internal string Channel;
        internal string AppVersion;
        internal string Role = "REPORTER";
        internal string UserId;
        internal string ContractorName;
        internal string LoginAt;
        internal string LastActivityAt;
        internal string LastActivityType;
        internal long SessionGeneration;
        internal bool Connected;
        internal bool HasConnectionEvidence;
    }

    internal sealed class D173ReporterPresenceClient
    {
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly Action<string> _log;
        internal bool LiteRosterUnavailable {get;private set;}=true;
        internal D173ReporterPresenceClient(Action<string> log) { _log = log; }

        internal List<ReporterOnlineView> Load(AgentSession session)
        {
            if (session == null || string.IsNullOrWhiteSpace(session.IdToken))
                throw new InvalidOperationException("AGENT_SESSION_REQUIRED");
            var raw = FirestoreHttpTransport.SendJson(
                "GET", AgentConfig.ApiBaseUrl + "/api/agent/d173/reporter-online?include_lite=1",
                session.IdToken, null,
                "SUPRA-Inventory-Relay-Agent/" + AgentConfig.AgentBuild,
                10000, false, _log, "reporter-online", 1);
            var payload = _json.DeserializeObject(raw) as Dictionary<string, object>;
            var schema = payload != null && payload.ContainsKey("schema_version")
                ? Convert.ToInt32(payload["schema_version"]) : 0;
            var source = payload != null && payload.ContainsKey("source")
                ? Convert.ToString(payload["source"]) : "";
            if (payload == null || !((schema == 1 && source == "AUTHENTICATED_REALTIME_SOCKET") ||
                (schema == 2 && source == "AUTHENTICATED_INTERACTIVE_SESSION")))
                throw new InvalidOperationException("REPORTER_PRESENCE_INVALID_SOURCE");
            var rows = new List<ReporterOnlineView>();
            LiteRosterUnavailable=!payload.ContainsKey("lite_status")||Convert.ToString(payload["lite_status"])!="OK";
            // New additive v1 sessions are typed Inventory WebSocket connections.
            // Only these authenticated attachments count; never read Firebase
            // user records or foreign app logins to infer online status.
            var sessions = payload.ContainsKey("sessions") ? payload["sessions"] as IEnumerable : null;
            if (sessions != null)
            {
                foreach (var value in sessions)
                {
                    var row = value as Dictionary<string, object>;
                    if (row == null) continue;
                    Func<string,string> valueOf = key =>
                        row.ContainsKey(key) ? Convert.ToString(row[key]) ?? "" : "";
                    var role = valueOf("role").Trim().ToUpperInvariant();
                    var channel = valueOf("channel").Trim().ToUpperInvariant();
                    var code = valueOf("employee_code").Trim();
                    var name = valueOf("display_name").Trim();
                    var version = valueOf("app_version").Trim();
                    if (!new[] { "PICKER", "REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT" }.Contains(role)
                        || !new[] { "WEB", "ANDROID" }.Contains(channel)
                        || (role == "PICKER" && channel == "ANDROID")
                        || code.Length > 36 || name.Length > 96 || version.Length > 24
                        || (code.Length == 0 && name.Length == 0)) continue;
                    // A realtime socket-only source is proof of connection;
                    // a v2 interactive session needs its explicit connected field.
                    var hasEvidence = schema == 1 || row.ContainsKey("connected");
                    var connected = schema == 1 ||
                        (row.ContainsKey("connected") && Convert.ToBoolean(row["connected"]));
                    long generation;
                    if (!long.TryParse(valueOf("session_generation"), out generation)) generation = 0;
                    rows.Add(new ReporterOnlineView {
                        EmployeeCode = code, DisplayName = name,
                        Channel = channel, AppVersion = version, Role = role,
                        UserId = valueOf("user_id"), ContractorName = valueOf("contractor_name"),
                        LoginAt = valueOf("login_at"), LastActivityAt = valueOf("last_activity_at"),
                        LastActivityType = valueOf("last_activity_type"),
                        SessionGeneration = generation, Connected = connected,
                        HasConnectionEvidence = hasEvidence,
                    });
                    if (rows.Count >= 300) break;
                }
                AddLiteSessions(payload,rows);
                return rows;
            }
            var values = payload.ContainsKey("reporters") ? payload["reporters"] as IEnumerable : null;
            if (values == null) throw new InvalidOperationException("REPORTER_PRESENCE_INVALID_ROWS");
            foreach (var value in values)
            {
                var row = value as Dictionary<string, object>;
                if (row == null) continue;
                Func<string,string> field = key => row.ContainsKey(key) ? Convert.ToString(row[key]) ?? "" : "";
                var code = field("employee_code").Trim();
                var name = field("display_name").Trim();
                var channel = field("channel");
                if (code.Length > 36 || name.Length > 96 ||
                    (channel != "ANDROID" && channel != "WEB" && channel != "ANDROID+WEB"))
                    continue;
                if (code.Length == 0 && name.Length == 0) continue;
                var android = field("android_version").Trim();
                var web = field("web_version").Trim();
                if (android.Length > 24 || web.Length > 24) continue;
                var version = string.Join(" / ", new[] {
                    android.Length > 0 ? android : null,
                    web.Length > 0 ? "Web " + web : null
                }.Where(x => !string.IsNullOrWhiteSpace(x)));
                rows.Add(new ReporterOnlineView { EmployeeCode = code, DisplayName = name, Channel = channel, AppVersion = version });
                if (rows.Count >= 100) break;
            }
            AddLiteSessions(payload,rows);
            return rows;
        }
        private void AddLiteSessions(Dictionary<string,object> payload,List<ReporterOnlineView> rows)
        {
            if(LiteRosterUnavailable)return;
            var list=payload.ContainsKey("lite_sessions")?payload["lite_sessions"] as IEnumerable:null;
            if(list==null){LiteRosterUnavailable=true;return;}
            var added=0;
            foreach(var value in list){
                var row=value as Dictionary<string,object>;if(row==null)continue;
                Func<string,string> get=k=>row.ContainsKey(k)?Convert.ToString(row[k])??"":"";
                var instance=get("instance_id");var user=get("user_id");var machine=get("machine");var version=get("app_version");
                DateTimeOffset login;
                if(!System.Text.RegularExpressions.Regex.IsMatch(instance,@"\Alite-[0-9a-f]{32}\z")||
                    string.IsNullOrWhiteSpace(user)||user.Length>180||machine.Length>160||
                    (version.Length>0&&!System.Text.RegularExpressions.Regex.IsMatch(version,@"\A\d{1,5}\.\d{1,5}\.\d{1,5}\z"))||
                    !DateTimeOffset.TryParse(get("login_at"),out login)||get("connection_status")!="UNKNOWN")continue;
                rows.Add(new ReporterOnlineView{EmployeeCode=user,UserId=user,DisplayName=machine,Channel="AGENT_LITE",
                    Role="AGENT_LITE",AppVersion=version,LoginAt=get("login_at"),LastActivityType="LOGIN",
                    LastActivityAt=get("login_at"),SessionGeneration=login.ToUnixTimeMilliseconds(),
                    HasConnectionEvidence=false,Connected=false});
                if(++added>=100)break;
            }
        }
    }
}
