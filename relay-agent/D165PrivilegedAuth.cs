using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Windows.Forms;

namespace SupraInventoryRelayAgent
{
    internal sealed partial class AgentForm
    {
        private readonly Button _d165SendAuthCode = new Button();

        private static bool IsD165OneTimeAgentLogin(string value)
        {
            var login = CleanAgentUsername(value).Trim().ToLowerInvariant();
            return login == "admin" || login == "tamnv2" || login == "vps";
        }

        private bool D165GatewayConfigured()
        {
            var url = AgentConfig.AgentLogGatewayUrl ?? "";
            return url.StartsWith("https://", StringComparison.OrdinalIgnoreCase) &&
                   url.IndexOf("__", StringComparison.Ordinal) < 0;
        }

        private Dictionary<string, object> D165PostJson(
            string url,
            Dictionary<string, object> payload,
            string bearerToken,
            out int status,int timeoutMs=10000)
        {
            status = 0;
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "POST";
                request.Accept = "application/json";
                request.ContentType = "application/json; charset=utf-8";
                request.UserAgent = "SUPRA-Inventory-Agent/D165";
                // Allow the Worker to complete the bounded OTP rotation attempt.
                request.Timeout = timeoutMs;
                request.ReadWriteTimeout = timeoutMs;
                request.KeepAlive = false;
                if (!string.IsNullOrWhiteSpace(bearerToken))
                    request.Headers[HttpRequestHeader.Authorization] = "Bearer " + bearerToken;

                var json = _json.Serialize(payload ?? new Dictionary<string, object>());
                var bytes = Encoding.UTF8.GetBytes(json);
                request.ContentLength = bytes.Length;
                using (var output = request.GetRequestStream())
                    output.Write(bytes, 0, bytes.Length);

                using (var response = (HttpWebResponse)request.GetResponse())
                using (var input = response.GetResponseStream())
                using (var reader = input == null ? null : new StreamReader(input))
                {
                    status = (int)response.StatusCode;
                    var body = reader == null ? "{}" : reader.ReadToEnd();
                    return Map(_json.DeserializeObject(body));
                }
            }
            catch (WebException ex)
            {
                var response = ex.Response as HttpWebResponse;
                if (response == null) throw;
                status = (int)response.StatusCode;
                try
                {
                    using (response)
                    using (var input = response.GetResponseStream())
                    using (var reader = input == null ? null : new StreamReader(input))
                    {
                        var body = reader == null ? "{}" : reader.ReadToEnd();
                        return Map(_json.DeserializeObject(body));
                    }
                }
                catch
                {
                    return new Dictionary<string, object>(StringComparer.Ordinal);
                }
            }
        }

        private Dictionary<string, object> D165PostThroughGateway(
            string action,
            Dictionary<string, object> fields,
            out int status,int timeoutMs=10000)
        {
            if (!D165GatewayConfigured()) throw new InvalidOperationException("Agent Operations Gateway chưa sẵn sàng.");
            var payload = new Dictionary<string, object>(StringComparer.Ordinal)
            {
                { "action", action }
            };
            if (fields != null)
            {
                foreach (var row in fields) payload[row.Key] = row.Value;
            }
            return D165PostJson(AgentConfig.AgentLogGatewayUrl, payload, "", out status,timeoutMs);
        }

        private Dictionary<string, object> D165GatewayFirst(
            string action,
            string workerPath,
            Dictionary<string, object> fields,
            string bearerToken,
            out int status)
        {
            // D165: use the same authoritative Worker login verifier as Web.
            // Office can block Cloudflare; fall back to the existing scoped Apps
            // Script relay on TRANSPORT failures only, never on HTTP auth denial.
            object username;
            var vps=fields!=null && fields.TryGetValue("username",out username) &&
                string.Equals(Convert.ToString(username),"vps",StringComparison.OrdinalIgnoreCase);
            if (action=="privileged_agent_reauth") vps=FirestoreVpsReclaim.IsVps(SnapshotSession());
            var timeoutMs=vps ? 25000 : 10000;
            Exception directError = null;
            try
            {
                var direct = D165PostJson(
                    AgentConfig.ApiBaseUrl.TrimEnd('/') + workerPath,
                    fields,
                    bearerToken,
                    out status,timeoutMs);
                AgentDiagnostics.Write("D165 PRIVILEGED_AUTH route=WORKER result=HTTP_" + status);
                return direct;
            }
            catch (Exception ex)
            {
                directError = ex;
                var web=ex as WebException;
                if (vps && action!="request_privileged_auth_code" && web!=null &&
                    (web.Status==WebExceptionStatus.Timeout || web.Status==WebExceptionStatus.ReceiveFailure ||
                     web.Status==WebExceptionStatus.ConnectionClosed || web.Status==WebExceptionStatus.SendFailure))
                    throw new InvalidOperationException("Chưa rõ kết quả xác thực VPS. Không tự gửi lại mã một lần đã có thể được sử dụng; hãy kiểm tra email hoặc lấy mã mới.");
                AgentDiagnostics.Write("D165 PRIVILEGED_AUTH route=WORKER transport=FAIL type=" + ex.GetType().Name);
            }

            if (!D165GatewayConfigured()) throw directError;
            try
            {
                var gatewayFields = new Dictionary<string, object>(fields ?? new Dictionary<string, object>());
                if (!string.IsNullOrWhiteSpace(bearerToken)) gatewayFields["id_token"] = bearerToken;
                var gateway = D165PostThroughGateway(action, gatewayFields, out status,timeoutMs);
                object workerStatus;
                if (gateway.TryGetValue("worker_status", out workerStatus))
                {
                    int parsed;
                    if (int.TryParse(Convert.ToString(workerStatus), out parsed)) status = parsed;
                }
                AgentDiagnostics.Write("D165 PRIVILEGED_AUTH route=GATEWAY result=HTTP_" + status);
                return gateway;
            }
            catch (Exception ex)
            {
                AgentDiagnostics.Write("D165 PRIVILEGED_AUTH route=GATEWAY transport=FAIL type=" + ex.GetType().Name);
                throw new InvalidOperationException("Không kết nối được máy chủ xác thực Báo hàng qua cả Worker và Gateway.");
            }
        }

        private void RequestD165OneTimeCode()
        {
            string username = "";
            UiSync(() => username = _username.Text.Trim());
            if (!IsD165OneTimeAgentLogin(username))
            {
                Ui(() => MessageBox.Show(
                    "Gửi mã một lần chỉ áp dụng cho admin, tamnv2 hoặc VPS.",
                    "Mật khẩu một lần",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information));
                return;
            }

            try
            {
                int status;
                var root = D165GatewayFirst(
                    "request_privileged_auth_code",
                    "/api/auth/privileged-code",
                    new Dictionary<string, object> { { "username", username.ToLowerInvariant() } },
                    "",
                    out status);
                var ok = status >= 200 && status < 300;
                object gatewayOk;
                if (root.TryGetValue("ok", out gatewayOk)) ok = Convert.ToBoolean(gatewayOk);
                if (!ok)
                {
                    var message = MapString(root, "message");
                    if (string.IsNullOrWhiteSpace(message)) message = "Không gửi được mã một lần.";
                    throw new InvalidOperationException(message);
                }
                Ui(() => MessageBox.Show(
                    "Đã gửi mật khẩu một lần tới email quản trị. Hãy dùng mã mới nhất.",
                    "Mật khẩu một lần",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information));
                Log("D165 PRIVILEGED_AUTH code_request=PASS user=" + CleanAgentUsername(username));
            }
            catch (Exception ex)
            {
                Log("D165 PRIVILEGED_AUTH code_request=FAIL type=" + ex.GetType().Name);
                Ui(() => MessageBox.Show(
                    "Không gửi được mật khẩu một lần: " + SafeMessage(ex),
                    "Mật khẩu một lần",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error));
            }
        }

        private void D165ReportNextOtp(Dictionary<string,object> root,string login)
        {
            if (!string.Equals(CleanAgentUsername(login), "vps", StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(MapString(root,"mode"),"OTP",StringComparison.OrdinalIgnoreCase)) return;
            object raw;
            if (!root.TryGetValue("next_code_sent",out raw) || !object.Equals(raw,false)) return;
            Log("D165 VPS_OTP next_delivery=UNCONFIRMED");
            UiSync(()=>MessageBox.Show(this,
                "Mã email vừa nhập đã được sử dụng, nhưng chưa gửi được mã mới. Hãy bấm Gửi mã một lần ở màn hình đăng nhập hoặc dùng mã xác thực dự phòng đã thiết lập.",
                "Cảnh báo gửi mã VPS",MessageBoxButtons.OK,MessageBoxIcon.Warning));
        }

        private AgentSession D165PrivilegedAgentLogin(string username, string proof)
        {
            var normalizedLogin = CleanAgentUsername(username).Trim().ToLowerInvariant();
            if (!IsD165OneTimeAgentLogin(normalizedLogin))
                throw new InvalidOperationException("Tài khoản này không dùng cơ chế đăng nhập đặc quyền Agent.");

            int status;
            var root = D165GatewayFirst(
                "privileged_agent_login",
                "/api/auth/privileged-agent-login",
                new Dictionary<string, object>
                {
                    { "username", normalizedLogin },
                    { "password", proof }
                },
                "",
                out status);

            var ok = status >= 200 && status < 300;
            object gatewayOk;
            if (root.TryGetValue("ok", out gatewayOk)) ok = Convert.ToBoolean(gatewayOk);
            if (!ok)
            {
                var message = MapString(root, "message");
                if (string.IsNullOrWhiteSpace(message)) message = MapString(root, "error");
                throw new InvalidOperationException(string.IsNullOrWhiteSpace(message) ? "Mật khẩu xác nhận không đúng." : message);
            }

            var idToken = MapString(root, "id_token");
            var refreshToken = MapString(root, "refresh_token");
            var firebaseUid = FirebaseUidFromIdToken(idToken);
            var audience = FirebaseAudienceFromIdToken(idToken);
            var role = FirebaseClaimFromIdToken(idToken, "app_role");
            var baseRole = FirebaseClaimFromIdToken(idToken, "app_base_role");
            var appUserId = FirebaseClaimFromIdToken(idToken, "app_user_id");
            if (!string.Equals(audience, AgentConfig.FirebaseProjectId, StringComparison.Ordinal) ||
                !IsAgentOperatorRole(role, baseRole) ||
                string.IsNullOrWhiteSpace(appUserId) ||
                string.IsNullOrWhiteSpace(refreshToken))
                throw new InvalidOperationException("Phiên Agent đặc quyền không hợp lệ.");

            D165ReportNextOtp(root,normalizedLogin);
            return new AgentSession
            {
                IdToken = idToken,
                RefreshToken = refreshToken,
                UserId = firebaseUid,
                AppUserId = appUserId,
                LoginName = normalizedLogin,
                Role = role,
                BaseRole = baseRole,
                ExpiresUtc = DateTime.UtcNow.AddSeconds(Math.Max(60, ParseInt(root, "expires_in", 3600)))
            };
        }

        private bool VerifyD165PrivilegedAgentProof(AgentSession session, string proof)
        {
            EnsureFreshToken();
            session = SnapshotSession();
            int status;
            var root = D165GatewayFirst(
                "privileged_agent_reauth",
                "/api/agent/reauth",
                new Dictionary<string, object> { { "proof", proof } },
                session.IdToken,
                out status);
            var ok = status >= 200 && status < 300 &&
                     string.Equals(MapString(root, "status"), "verified", StringComparison.OrdinalIgnoreCase);
            object gatewayOk;
            if (root.TryGetValue("ok", out gatewayOk)) ok = ok && Convert.ToBoolean(gatewayOk);
            if (ok) D165ReportNextOtp(root,session.LoginName);
            return ok;
        }
    }
}
