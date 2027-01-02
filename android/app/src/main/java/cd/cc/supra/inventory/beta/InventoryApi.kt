package cd.cc.supra.inventory.beta

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.time.ZoneId
import java.util.UUID

data class AppSession(
    val idToken: String,
    val refreshToken: String,
    val userId: String,
    val displayName: String,
    val role: String,
    val employeeCode: String?,
    val contractorName: String? = null,
    val shortageReportingEnabled: Boolean = false,
    val shortageReportingRevision: Long = -1L,
    val relayCustomToken: String? = null,
)

data class AndroidOperatingWindow(
    val isOpen: Boolean,
    val serverNowMs: Long,
    val closesAtMs: Long?,
    val projectionOpenUntilMs: Long?,
    val overtimeUntilMs: Long?,
    val scheduleKey: String,
    val scheduleVersion: Long,
    val decision: String?,
    val normalWindowOpen: Boolean,
    val overtimeOpen: Boolean,
    val earlyStartOpen: Boolean,
    val startMinutes: Int = 6 * 60,
    val endMinutes: Int = 22 * 60,
    val overtimeCutoffMinutes: Int = 5 * 60,
)

data class SkuItem(val sku: String, val productName: String)
data class CatalogInfo(
    val count: Int, val version: String,
    val skuDayReady: Boolean = false,
    val skuDayVn: String = "",
    val skuDayWarning: String? = null,
)
data class CatalogPage(val items: List<SkuItem>, val nextAfter: String?)
data class CatalogDeltaPage(val items: List<SkuItem>, val nextUpdatedAt: String?, val nextSku: String?)

data class PickerReport(
    val ticketId: String,
    val batchId: String,
    val sku: String,
    val productName: String,
    val status: String,
    val batchStatus: String,
    val resolution: String?,
    val reportedAt: String,
    val withdrawDeadlineAt: String,
    val withdrawnAt: String?,
    val resolvedAt: String?,
    val autoSkipDeadlineAt: String? = null,
    val autoSkipAllowedAt: String? = null,
    val resolutionSource: String? = null,
    val resolvedByDisplayName: String? = null,
    val resolvedByEmployeeCode: String? = null,
    val batchVersion: Int = 1,
    val previousBatchId: String? = null,
    val resultEventId: String? = null,
    val receivedAt: String? = null,
    val displayedAt: String? = null,
    val acknowledgedAt: String? = null,
)

data class PickerResult(
    val resultEventId: String,
    val batchId: String,
    val batchVersion: Int,
    val sku: String,
    val productName: String,
    val status: String,
    val resolution: String,
    val resolvedAt: String?,
    val resolutionSource: String?,
    val resolvedByDisplayName: String?,
    val resolvedByEmployeeCode: String?,
    val resolvedByRole: String?,
    val receivedAt: String?,
    val displayedAt: String?,
    val acknowledgedAt: String?,
    val correctionFromStatus: String? = null,
)

data class ReporterBatch(
    val batchId: String,
    val sku: String,
    val productName: String,
    val firstReportAt: String,
    val affectedPickerCount: Int,
    val version: Int = 1,
    val previousBatchId: String? = null,
    val previousResolvedAt: String? = null,
    val recurrenceMinutes: Int? = null,
    val slaState: String = "UNCONFIGURED",
    val waitingMinutes: Int = 0,
    val warningAt: String? = null,
    val escalationAt: String? = null,
    val autoSkipAt: String? = null,
    val autoSkipEnabled: Boolean = false,
    val autoSkipMode: String? = null,
    val serverNow: String? = null,
)

data class ReporterQueueSnapshot(
    val items: List<ReporterBatch>,
    val total: Int,
)

data class ReporterOverdueBatch(
    val batchId: String,
    val sku: String,
    val productName: String,
    val firstReportAt: String,
    val firstOverdueAt: String?,
    val reminderLevel: Int = 0,
    val overduePickerCount: Int,
    val waitingPickerCount: Int,
    val version: Int,
)

data class ReporterOverdueSnapshot(
    val items: List<ReporterOverdueBatch>,
    val total: Int,
    val enabled: Boolean,
    val autoSkipMode: String?,
)

data class ReporterCountersSnapshot(
    val queueTotal: Int,
    val overdueTotal: Int,
    val autoSkipEnabled: Boolean,
    val autoSkipMode: String?,
)

data class ReporterRecentCounts(
    val hasStock: Int = 0,
    val skipAllowed: Int = 0,
    val withdrawn: Int = 0,
)

data class ReporterRecentSnapshot(
    val items: List<ReporterRecent>,
    val counts: ReporterRecentCounts,
    val serverNowMs: Long = 0L,
)

data class ReporterRecent(
    val batchId: String,
    val sku: String,
    val productName: String,
    val status: String,
    val firstReportAt: String,
    val resolvedAt: String?,
    val resolutionSource: String? = null,
    val resolvedByDisplayName: String? = null,
    val resolvedByEmployeeCode: String? = null,
    val correctionDeadlineAt: String?,
    val correctionAllowed: Boolean = false,
    val affectedPickerCount: Int,
    val version: Int = 1,
    val previousBatchId: String? = null,
    val ackTargetCount: Int = 0,
    val acknowledgedCount: Int = 0,
)

data class BatchTicket(
    val ticketId: String,
    val pickerEmployeeCode: String,
    val pickerDisplayName: String,
    val status: String,
    val reportedAt: String,
    val autoSkipDeadlineAt: String? = null,
    val autoSkipAllowedAt: String? = null,
    val resolution: String? = null,
    val resolutionSource: String? = null,
    val resultEventId: String? = null,
    val acknowledgedAt: String? = null,
)

data class RealtimeDeltaEvent(
    val seq: Long,
    val event: String,
    val eventId: String,
    val scopes: Set<String>,
    val batchId: String?,
    val batchVersion: Int?,
    val metadata: JSONObject? = null,
    val snapshot: JSONObject? = null,
)

data class RealtimeDelta(
    val events: List<RealtimeDeltaEvent>,
    val latestSeq: Long,
    val cursorSeq: Long,
    val retainedFromSeq: Long,
    val streamEpoch: String,
    val hasMore: Boolean,
    val resyncRequired: Boolean,
    val resyncReason: String?,
)

class ApiException(
    val httpStatus: Int,
    val code: String,
    override val message: String,
) : Exception(message)

data class D173ReporterReadModel(val queue: ReporterQueueSnapshot, val recent: ReporterRecentSnapshot,
    val counters: ReporterCountersSnapshot, val overdue: ReporterOverdueSnapshot?,
    val latestSeq: Long, val streamEpoch: String)
data class D173PickerReadModel(val reports: List<PickerReport>, val results: List<PickerResult>)

class InventoryApi(
    private val baseUrl: String,
    private val userAgent: String,
    private val onSessionChanged: (AppSession?) -> Unit = {},
) {
    @Volatile var session: AppSession? = null
        private set
    @Volatile var lastOperatingWindow: AndroidOperatingWindow? = null
        private set
    // Server-derived Picker login boundary (not inferred from PDA clock).
    @Volatile var pickerShiftLogoutAtMs: Long = 0L
        private set
    @Volatile var pickerShiftServerNowMs: Long = 0L
        private set
    internal val commands = D173CommandTransport { session }
    private val intents = D173IntentJournal()
    internal var onCommandProofChanged: (() -> Unit)? = null

    private fun updateSession(next: AppSession?) {
        val changed = next == null || session?.userId != next.userId || session?.idToken != next.idToken
        if (next == null || session == null || intentOwner(next) != session?.let { intentOwner(it) }) intents.clear()
        session = next
        if (changed) commands.reset()
        onSessionChanged(next)
        if (changed) onCommandProofChanged?.invoke()
    }

    private fun intentOwner(owner: AppSession): String = try {
        val claims = JSONObject(String(java.util.Base64.getUrlDecoder().decode(owner.idToken.split('.')[1]), Charsets.UTF_8))
        val channel = claims.getString("app_session_channel")
        val generation = claims.getLong("app_session_generation")
        require(generation > 0L)
        "${owner.userId}|$channel|$generation"
    } catch (_: Exception) { "${owner.userId}|${owner.idToken}" }

    private fun parseCapabilityBoolean(value: JSONObject, key: String): Boolean {
        if (!value.has(key) || value.isNull(key)) return false
        return when (val raw = value.opt(key)) {
            is Boolean -> raw
            is Number -> raw.toInt() == 1
            is String -> when (raw.trim().lowercase()) {
                "1", "true", "yes", "on", "enabled" -> true
                "0", "false", "no", "off", "disabled", "" -> false
                else -> false
            }
            else -> false
        }
    }

    private fun parseCapabilityRevision(value: JSONObject): Long =
        when (val raw = value.opt("shortage_reporting_revision")) {
            is Number -> raw.toLong().coerceAtLeast(0L)
            is String -> raw.trim().toLongOrNull()?.coerceAtLeast(0L) ?: 0L
            else -> 0L
        }

    fun restoreSession(next: AppSession) {
        updateSession(next)
    }

    fun clearSession() { updateSession(null) }

    fun logoutInteractive(deviceId: String) {
        val current = session
        if (current == null) return
        try {
            request(
                "POST",
                "/api/auth/logout",
                JSONObject().put("device_id", deviceId),
                authorized = true,
                allowRefreshRetry = false,
            )
        } finally {
            updateSession(null)
        }
    }

    fun login(username: String, password: String, deviceId: String, force: Boolean = false): AppSession {
        val payload = request(
            method = "POST",
            path = "/api/auth/login",
            body = JSONObject()
                .put("username", username)
                .put("password", password)
                .put("client_type", "ANDROID")
                .put("device_id", deviceId)
                .put("force", force),
            authorized = false,
        )
        val user = payload.optJSONObject("user") ?: JSONObject()
        val next = AppSession(
            idToken = payload.optString("id_token"),
            refreshToken = payload.optString("refresh_token"),
            userId = user.optString("user_id", username),
            displayName = user.optString("display_name", username),
            role = user.optString("role", "AUTH"),
            employeeCode = nullable(user, "employee_code"),
            contractorName = nullable(user, "contractor_name"),
            shortageReportingEnabled = parseCapabilityBoolean(user, "shortage_reporting_enabled"),
            shortageReportingRevision = parseCapabilityRevision(user),
            relayCustomToken = payload.optString("firebase_custom_token").takeIf { it.isNotBlank() },
        )
        if (next.idToken.isBlank() || next.refreshToken.isBlank()) throw IllegalStateException("Phiên đăng nhập trả về không đầy đủ.")
        payload.optJSONObject("operating_window")?.let { lastOperatingWindow = parseOperatingWindow(it) }
        pickerShiftLogoutAtMs = if (next.role == "PICKER") payload.optLong("picker_shift_logout_at_ms", 0L) else 0L
        pickerShiftServerNowMs = if (next.role == "PICKER") payload.optLong("picker_shift_server_now_ms", 0L) else 0L
        updateSession(next)
        return next
    }

    fun refreshProfile(): AppSession {
        val current = session ?: throw ApiException(401, "AUTH_REQUIRED", "Chưa đăng nhập.")
        val payload = request("GET", "/api/auth/me")
        val user = payload.optJSONObject("user") ?: JSONObject()
        val nextRole = user.optString("role", current.role)
        val incomingEnabled = parseCapabilityBoolean(user, "shortage_reporting_enabled")
        val incomingRevision = parseCapabilityRevision(user)
        val capability = when {
            nextRole != "PICKER" -> true to incomingRevision
            current.shortageReportingRevision < 0L -> incomingEnabled to incomingRevision
            incomingRevision > current.shortageReportingRevision -> incomingEnabled to incomingRevision
            incomingRevision < current.shortageReportingRevision -> current.shortageReportingEnabled to current.shortageReportingRevision
            incomingEnabled == current.shortageReportingEnabled -> current.shortageReportingEnabled to current.shortageReportingRevision
            else -> false to current.shortageReportingRevision // same revision + different value: fail closed
        }
        val next = current.copy(
            userId = user.optString("user_id", current.userId),
            displayName = user.optString("display_name", current.displayName),
            role = nextRole,
            employeeCode = nullable(user, "employee_code") ?: current.employeeCode,
            contractorName = nullable(user, "contractor_name") ?: current.contractorName,
            shortageReportingEnabled = capability.first,
            shortageReportingRevision = capability.second,
        )
        updateSession(next)
        return next
    }

    fun applyShortageReportingCapability(enabled: Boolean, revision: Long): AppSession? {
        val current = session ?: return null
        if (current.role != "PICKER") return current
        val next = when {
            current.shortageReportingRevision < 0L || revision > current.shortageReportingRevision ->
                current.copy(shortageReportingEnabled = enabled, shortageReportingRevision = revision)
            revision < current.shortageReportingRevision -> current
            enabled == current.shortageReportingEnabled -> current
            else -> current.copy(shortageReportingEnabled = false) // same revision conflict: fail closed
        }
        if (next != current) updateSession(next)
        return next
    }

    fun getD167MealState(): JSONObject = request("GET", "/api/reporter/meal-break")

    fun confirmD167Meal(period: String, choice: String): JSONObject =
        request("POST", "/api/reporter/meal-break", JSONObject().put("period", period).put("choice", choice))

    fun getAndroidOperatingWindow(): AndroidOperatingWindow {
        val parsed = parseOperatingWindow(request("GET", "/api/auth/android-window"))
        lastOperatingWindow = parsed
        return parsed
    }

    private fun parseOperatingWindow(payload: JSONObject): AndroidOperatingWindow = AndroidOperatingWindow(
        isOpen = payload.optBoolean("is_open", false),
        serverNowMs = payload.optLong("server_now_ms", 0L),
        closesAtMs = payload.optLong("closes_at_ms", 0L).takeIf { it > 0L },
        projectionOpenUntilMs = payload.optLong("projection_open_until_ms", 0L).takeIf { it > 0L },
        overtimeUntilMs = payload.optLong("overtime_until_ms", 0L).takeIf { it > 0L },
        scheduleKey = payload.optString("schedule_key"),
        scheduleVersion = payload.optLong("schedule_version", 0L),
        decision = nullable(payload, "decision"),
        normalWindowOpen = payload.optBoolean("normal_window_open", false),
        overtimeOpen = payload.optBoolean("overtime_open", false),
        earlyStartOpen = payload.optBoolean("early_start_open", false),
        startMinutes = payload.optInt("start_minutes", 6 * 60),
        endMinutes = payload.optInt("end_minutes", 22 * 60),
        overtimeCutoffMinutes = payload.optInt("overtime_cutoff_minutes", 5 * 60),
    )

    fun registerNotificationDevice(deviceId: String, token: String): JSONObject = request(
        "POST", "/api/notifications/device",
        JSONObject().put("device_id", deviceId).put("token", token).put("platform", "ANDROID")
            .put("version_code", BuildConfig.VERSION_CODE)
            .put("version_name", BuildConfig.VERSION_NAME),
    )

    fun unregisterNotificationDevice(deviceId: String): JSONObject = request(
        "DELETE", "/api/notifications/device",
        JSONObject().put("device_id", deviceId).put("platform", "ANDROID"),
    )

    fun uploadRuntimeLog(
        severity: String,
        reason: String,
        generatedAt: String,
        device: JSONObject,
        payload: JSONObject,
        bundleId: String = "",
        boundaryId: String = "",
        traceId: String = "",
        originUserId: String = "",
    ): JSONObject = request(
        "POST", "/api/logs/upload",
        JSONObject()
            .put("source", "ANDROID")
            .put("severity", severity.uppercase())
            .put("reason", reason)
            .put("generated_at", generatedAt)
            .put("bundle_id", bundleId)
            .put("boundary_id", boundaryId)
            .put("trace_id", traceId)
            .put("origin_user_id", originUserId.takeIf { it.isNotBlank() })
            .put("content_sha256", sha256Hex(payload.toString()))
            .put("receipt_capabilities", JSONArray().put("archive_receipt_v2"))
            .put("device", device)
            .put("payload", payload),
    )

    private fun sha256Hex(value: String): String = java.security.MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(StandardCharsets.UTF_8))
        .joinToString("") { byte -> "%02x".format(byte) }

    fun createRealtimeTicket(): String {
        val payload = request("POST", "/api/realtime/ticket", JSONObject().put("client_type", "ANDROID").put("app_version", "vc${BuildConfig.VERSION_CODE}"))
        return payload.optString("ticket").takeIf { it.isNotBlank() }
            ?: throw IllegalStateException("Service không cấp được realtime ticket.")
    }

    fun getRealtimeDelta(afterSeq: Long, streamEpoch: String, limit: Int = 100): RealtimeDelta {
        val epochParam = if (streamEpoch.isBlank()) "" else "&stream_epoch=${enc(streamEpoch)}"
        val payload = request(
            "GET",
            "/api/realtime/delta?after_seq=${afterSeq.coerceAtLeast(0)}&limit=${limit.coerceIn(1, 200)}$epochParam",
        )
        val array = payload.optJSONArray("events") ?: JSONArray()
        val events = ArrayList<RealtimeDeltaEvent>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            val scopesArray = row.optJSONArray("scopes") ?: JSONArray()
            val scopes = linkedSetOf<String>()
            for (i in 0 until scopesArray.length()) {
                scopesArray.optString(i).trim().takeIf { it.isNotBlank() }?.let { scopes += it }
            }
            events += RealtimeDeltaEvent(
                seq = row.optLong("seq", 0L),
                event = row.optString("event", row.optString("event_type")),
                eventId = row.optString("event_id"),
                scopes = scopes,
                batchId = nullable(row, "batch_id"),
                batchVersion = row.optInt("batch_version", -1).takeIf { it >= 0 },
                metadata = row.optJSONObject("metadata"),
                snapshot = row.optJSONObject("snapshot"),
            )
        }
        return RealtimeDelta(
            events = events,
            latestSeq = payload.optLong("latest_seq", 0L),
            cursorSeq = payload.optLong("cursor_seq", afterSeq),
            retainedFromSeq = payload.optLong("retained_from_seq", 0L),
            streamEpoch = payload.optString("stream_epoch"),
            hasMore = payload.optBoolean("has_more", payload.optBoolean("complete", true).not()),
            resyncRequired = payload.optBoolean("resync_required", false),
            resyncReason = nullable(payload, "resync_reason"),
        )
    }

    fun getCatalogInfo(): CatalogInfo {
        val payload = request("GET", "/api/skus/catalog-info")
        return CatalogInfo(
            count = payload.optInt("count", 0),
            version = payload.optString("version"),
            skuDayReady = payload.optBoolean("sku_day_ready", false),
            skuDayVn = payload.optString("sku_day_vn"),
            skuDayWarning = payload.optString("sku_day_warning").takeIf { it.isNotBlank() && it != "null" },
        )
    }

    fun getCatalogPage(after: String, limit: Int = 2000): CatalogPage {
        val payload = request("GET", "/api/skus/catalog?after=${enc(after)}&limit=$limit")
        val array = payload.optJSONArray("items") ?: JSONArray()
        val items = ArrayList<SkuItem>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            val sku = row.optString("sku").trim()
            val name = row.optString("product_name").trim()
            if (sku.isNotBlank() && name.isNotBlank()) items += SkuItem(sku, name)
        }
        return CatalogPage(items, nullable(payload, "next_after"))
    }

    fun getCatalogDelta(since: String, afterUpdatedAt: String, afterSku: String, limit: Int = 2000): CatalogDeltaPage {
        val payload = request("GET", "/api/skus/catalog-delta?since=${enc(since)}&after_updated_at=${enc(afterUpdatedAt)}&after_sku=${enc(afterSku)}&limit=$limit")
        val array = payload.optJSONArray("items") ?: JSONArray()
        val items = ArrayList<SkuItem>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            val sku = row.optString("sku").trim()
            val name = row.optString("product_name").trim()
            if (sku.isNotBlank() && name.isNotBlank()) items += SkuItem(sku, name)
        }
        return CatalogDeltaPage(items, nullable(payload, "next_updated_at"), nullable(payload, "next_sku"))
    }

    fun createPickerReport(sku: String): JSONObject = request(
        "POST", "/api/picker/reports",
        JSONObject().put("request_id", UUID.randomUUID().toString()).put("sku", sku).put("read_model", readModel("PICKER")),
    )

    fun getPickerReports(limit: Int = 200): List<PickerReport> = parsePickerReports(request("GET", "/api/picker/reports?limit=$limit&scope=APP_TODAY_OPEN"))

    private fun parsePickerReports(payload: JSONObject): List<PickerReport> {
        val array = payload.optJSONArray("items") ?: JSONArray()
        val rows = ArrayList<PickerReport>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            rows += PickerReport(
                ticketId = row.optString("ticket_id"), batchId = row.optString("batch_id"),
                sku = row.optString("sku"), productName = row.optString("product_name"),
                status = row.optString("status"), batchStatus = row.optString("batch_status"),
                resolution = nullable(row, "resolution"), reportedAt = row.optString("reported_at"),
                withdrawDeadlineAt = row.optString("withdraw_deadline_at"), withdrawnAt = nullable(row, "withdrawn_at"),
                resolvedAt = nullable(row, "resolved_at"),
                autoSkipDeadlineAt = nullable(row, "auto_skip_deadline_at"),
                autoSkipAllowedAt = nullable(row, "auto_skip_allowed_at"),
                resolutionSource = nullable(row, "resolution_source"),
                resolvedByDisplayName = nullable(row, "resolved_by_display_name"),
                resolvedByEmployeeCode = nullable(row, "resolved_by_employee_code"),
                batchVersion = row.optInt("batch_version", 1),
                previousBatchId = nullable(row, "previous_batch_id"), resultEventId = nullable(row, "result_event_id"),
                receivedAt = nullable(row, "received_at"), displayedAt = nullable(row, "displayed_at"),
                acknowledgedAt = nullable(row, "acknowledged_at"),
            )
        }
        return rows
    }

    fun getPickerResults(limit: Int = 100): List<PickerResult> = parsePickerResults(request("GET", "/api/picker/results?limit=$limit&display_only=1"))

    private fun parsePickerResults(payload: JSONObject): List<PickerResult> {
        val array = payload.optJSONArray("items") ?: JSONArray()
        val rows = ArrayList<PickerResult>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            rows += PickerResult(
                resultEventId = row.optString("result_event_id"), batchId = row.optString("batch_id"),
                batchVersion = row.optInt("batch_version", 1), sku = row.optString("sku"),
                productName = row.optString("product_name"), status = row.optString("status"),
                resolution = row.optString("resolution"), resolvedAt = nullable(row, "resolved_at"),
                resolutionSource = nullable(row, "resolution_source"),
                resolvedByDisplayName = nullable(row, "resolved_by_display_name"),
                resolvedByEmployeeCode = nullable(row, "resolved_by_employee_code"),
                resolvedByRole = nullable(row, "resolved_by_role"),
                correctionFromStatus = nullable(row, "correction_from_status"),
                receivedAt = nullable(row, "received_at"), displayedAt = nullable(row, "displayed_at"),
                acknowledgedAt = nullable(row, "acknowledged_at"),
            )
        }
        return rows
    }

    fun markResultStage(resultEventId: String, stage: String): JSONObject = request(
        "POST", "/api/picker/results/receipt",
        JSONObject().put("request_id", UUID.randomUUID().toString()).put("result_event_id", resultEventId).put("stage", stage),
    )

    fun acknowledgeResult(resultEventId: String): JSONObject = markResultStage(resultEventId, "ACKNOWLEDGED")

    fun withdrawPickerReport(ticketId: String): JSONObject = request(
        "POST", "/api/picker/reports/withdraw",
        JSONObject().put("request_id", UUID.randomUUID().toString()).put("ticket_id", ticketId).put("read_model", readModel("PICKER")),
    )

    fun getReporterQueue(limit: Int = 100): List<ReporterBatch> = getReporterQueueSnapshot(limit).items

    fun getReporterQueueSnapshot(limit: Int = 200): ReporterQueueSnapshot = parseReporterQueue(request("GET", "/api/reporter/queue?limit=$limit"))

    private fun parseReporterQueue(payload: JSONObject): ReporterQueueSnapshot {
        val serverNow = nullable(payload, "server_now")
        val array = payload.optJSONArray("items") ?: JSONArray()
        val rows = ArrayList<ReporterBatch>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            rows += ReporterBatch(
                batchId = row.optString("batch_id"), sku = row.optString("sku"), productName = row.optString("product_name"),
                firstReportAt = row.optString("first_report_at"), affectedPickerCount = row.optInt("affected_picker_count", 0),
                version = row.optInt("version", 1), previousBatchId = nullable(row, "previous_batch_id"),
                previousResolvedAt = nullable(row, "previous_resolved_at"),
                recurrenceMinutes = row.optInt("recurrence_minutes", -1).takeIf { it >= 0 },
                slaState = row.optString("sla_state", "UNCONFIGURED"), waitingMinutes = row.optInt("waiting_minutes", 0),
                warningAt = nullable(row, "warning_at"), escalationAt = nullable(row, "escalation_at"),
                autoSkipAt = nullable(row, "auto_skip_at"),
                autoSkipEnabled = row.optBoolean("auto_skip_enabled", false),
                autoSkipMode = nullable(row, "auto_skip_mode"),
                serverNow = serverNow,
            )
        }
        return ReporterQueueSnapshot(rows, payload.optInt("total", rows.size))
    }

    fun getReporterCountersSnapshot(serverNowMs: Long): ReporterCountersSnapshot {
        // The Worker validates a bounded from/to range even when Android only
        // consumes queue/overdue counters. Use the preceding server snapshot
        // clock, not the PDA clock, to keep the Vietnam business-day boundary.
        val zone = ZoneId.of("Asia/Ho_Chi_Minh")
        val nowMs = serverNowMs.takeIf { it > 0L } ?: System.currentTimeMillis()
        val businessDate = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
        val from = businessDate.atStartOfDay(zone).toInstant().toString()
        val to = businessDate.plusDays(1).atStartOfDay(zone).toInstant().toString()
        val payload = request("GET", "/api/reporter/counters?from=$from&to=$to")
        return parseReporterCounters(payload)
    }

    private fun parseReporterCounters(payload: JSONObject): ReporterCountersSnapshot {
        return ReporterCountersSnapshot(
            queueTotal = payload.optInt("queue_total", 0),
            overdueTotal = payload.optInt("overdue_total", 0),
            autoSkipEnabled = payload.optBoolean("auto_skip_enabled", false),
            autoSkipMode = nullable(payload, "auto_skip_mode"),
        )
    }

    fun getReporterOverdueSnapshot(limit: Int = 200): ReporterOverdueSnapshot = parseReporterOverdue(request("GET", "/api/reporter/overdue?limit=$limit"))

    private fun parseReporterOverdue(payload: JSONObject): ReporterOverdueSnapshot {
        val array = payload.optJSONArray("items") ?: JSONArray()
        val rows = ArrayList<ReporterOverdueBatch>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            rows += ReporterOverdueBatch(
                batchId = row.optString("batch_id"),
                sku = row.optString("sku"),
                productName = row.optString("product_name"),
                firstReportAt = row.optString("first_report_at"),
                firstOverdueAt = nullable(row, "first_overdue_at"),
                reminderLevel = row.optInt("reminder_level", 0),
                overduePickerCount = row.optInt("overdue_picker_count", 0),
                waitingPickerCount = row.optInt("waiting_picker_count", 0),
                version = row.optInt("version", 1),
            )
        }
        return ReporterOverdueSnapshot(
            items = rows,
            total = payload.optInt("total", rows.size),
            enabled = payload.optBoolean("enabled", false),
            autoSkipMode = nullable(payload, "auto_skip_mode"),
        )
    }

    fun getReporterRecent(limit: Int = 100): List<ReporterRecent> = getReporterRecentSnapshot(limit).items

    fun getReporterRecentSnapshot(limit: Int = 200): ReporterRecentSnapshot = parseReporterRecent(request("GET", "/api/reporter/recent?limit=$limit&scope=APP_TODAY_OPEN"))

    private fun parseReporterRecent(payload: JSONObject): ReporterRecentSnapshot {
        val array = payload.optJSONArray("items") ?: JSONArray()
        val rows = ArrayList<ReporterRecent>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            rows += ReporterRecent(
                batchId = row.optString("batch_id"), sku = row.optString("sku"), productName = row.optString("product_name"),
                status = row.optString("status"), firstReportAt = row.optString("first_report_at"), resolvedAt = nullable(row, "resolved_at"),
                resolutionSource = nullable(row, "resolution_source"),
                resolvedByDisplayName = nullable(row, "resolved_by_display_name"),
                resolvedByEmployeeCode = nullable(row, "resolved_by_employee_code"),
                correctionDeadlineAt = nullable(row, "correction_deadline_at"),
                correctionAllowed = row.optBoolean("correction_allowed", false),
                affectedPickerCount = row.optInt("affected_picker_count", 0),
                version = row.optInt("version", 1), previousBatchId = nullable(row, "previous_batch_id"),
                ackTargetCount = row.optInt("ack_target_count", 0), acknowledgedCount = row.optInt("acknowledged_count", 0),
            )
        }
        val totals = payload.optJSONObject("totals") ?: JSONObject()
        return ReporterRecentSnapshot(
            items = rows,
            counts = ReporterRecentCounts(
                hasStock = totals.optInt("has_stock", rows.count { it.status == "HAS_STOCK" }),
                skipAllowed = totals.optInt("skip_allowed", rows.count { it.status == "SKIP_ALLOWED" }),
                withdrawn = totals.optInt("withdrawn", rows.count { it.status == "CLOSED" }),
            ),
            serverNowMs = payload.optLong("server_now_ms", 0L),
        )
    }

    fun getBatchTickets(batchId: String): List<BatchTicket> {
        val payload = request("GET", "/api/reporter/batch-tickets?batch_id=${enc(batchId)}")
        val array = payload.optJSONArray("items") ?: JSONArray()
        val rows = ArrayList<BatchTicket>(array.length())
        for (index in 0 until array.length()) {
            val row = array.optJSONObject(index) ?: continue
            rows += BatchTicket(
                ticketId = row.optString("ticket_id"), pickerEmployeeCode = row.optString("picker_employee_code"),
                pickerDisplayName = row.optString("picker_display_name"), status = row.optString("status"),
                reportedAt = row.optString("reported_at"),
                autoSkipDeadlineAt = nullable(row, "auto_skip_deadline_at"),
                autoSkipAllowedAt = nullable(row, "auto_skip_allowed_at"),
                resolution = nullable(row, "resolution"),
                resolutionSource = nullable(row, "resolution_source"),
                resultEventId = nullable(row, "result_event_id"),
                acknowledgedAt = nullable(row, "acknowledged_at"),
            )
        }
        return rows
    }

    fun resolveBatch(batchId: String, resolution: String, includeOverdue: Boolean = false): JSONObject = request(
        "POST", "/api/reporter/batches/resolve",
        JSONObject().put("request_id", UUID.randomUUID().toString()).put("batch_id", batchId).put("resolution", resolution)
            .put("read_model", readModel("REPORTER", includeOverdue)),
    )

        // Corrected results must carry target and expected_version; the old
        // no-argument Skip helper caused INVALID_INPUT on Worker D165.
    // D165: HAS_STOCK corrections use the same server version fence as Web.
    fun correctResolvedBatch(batchId: String, target: String, expectedVersion: Int, includeOverdue: Boolean = false): JSONObject = request(
        "POST", "/api/reporter/batches/correct",
        JSONObject()
            .put("request_id", UUID.randomUUID().toString())
            .put("batch_id", batchId)
            .put("target", target)
            .put("expected_version", expectedVersion)
            .put("read_model", readModel("REPORTER", includeOverdue)),
    )

    private fun readModel(kind: String, includeOverdue: Boolean = false): JSONObject = JSONObject().put("kind", kind).put("params",
        if (kind == "PICKER") JSONObject().put("limit", "200").put("scope", "APP_TODAY_OPEN").put("result_limit", "50").put("display_only", "1")
        else JSONObject().put("limit", "200").put("recent_limit", "200").put("recent_scope", "APP_TODAY_OPEN")
            .put("include_overdue", if (includeOverdue) "1" else "0"))

    fun tryReporterSnapshot(includeOverdue: Boolean): D173ReporterReadModel? = try {
        parseReporterReadModel(request("GET", "/api/reporter/snapshot?limit=200&recent_limit=200&recent_scope=APP_TODAY_OPEN&include_overdue=${if (includeOverdue) 1 else 0}"))
    } catch (error: ApiException) { if (error.httpStatus == 404 || error.httpStatus == 501) null else throw error }

    fun tryPickerSnapshot(): D173PickerReadModel? = try {
        parsePickerReadModel(request("GET", "/api/picker/snapshot?limit=200&scope=APP_TODAY_OPEN&result_limit=50&display_only=1"))
    } catch (error: ApiException) { if (error.httpStatus == 404 || error.httpStatus == 501) null else throw error }

    fun parseReporterReadModel(wrapper: JSONObject?): D173ReporterReadModel? {
        if (!readModelViewMatches(wrapper, "REPORTER", mapOf("limit" to "200", "recent_limit" to "200", "recent_scope" to "APP_TODAY_OPEN"))) return null
        val snapshot = wrapper?.optJSONObject("snapshot") ?: return null
        val queue = snapshot.optJSONObject("queue") ?: return null
        val recent = snapshot.optJSONObject("recent") ?: return null
        val counters = snapshot.optJSONObject("counters") ?: return null
        if (queue.optJSONArray("items") == null || recent.optJSONArray("items") == null || !counters.has("queue_total")) return null
        val revision = wrapper.optJSONObject("revision") ?: return null
        return D173ReporterReadModel(parseReporterQueue(queue), parseReporterRecent(recent), parseReporterCounters(counters),
            snapshot.optJSONObject("overdue")?.let { parseReporterOverdue(it) },
            latestSeq = revision.optLong("latest_seq", 0L).coerceAtLeast(0L),
            streamEpoch = revision.optString("stream_epoch"))
    }

    fun parsePickerReadModel(wrapper: JSONObject?): D173PickerReadModel? {
        if (!readModelViewMatches(wrapper, "PICKER", mapOf("limit" to "200", "scope" to "APP_TODAY_OPEN", "result_limit" to "50", "display_only" to "1"))) return null
        val snapshot = wrapper?.optJSONObject("snapshot") ?: return null
        val reports = snapshot.optJSONObject("reports") ?: return null
        val results = snapshot.optJSONObject("results") ?: return null
        if (reports.optJSONArray("items") == null || results.optJSONArray("items") == null) return null
        return D173PickerReadModel(parsePickerReports(reports), parsePickerResults(results))
    }

    private fun readModelViewMatches(wrapper: JSONObject?, kind: String, expected: Map<String, String>): Boolean {
        val view = wrapper?.optJSONObject("view") ?: return false
        val params = view.optJSONObject("params") ?: return false
        val revision = wrapper.optJSONObject("revision") ?: return false
        val allowed = expected.keys + if (kind == "REPORTER") setOf("include_overdue") else emptySet()
        return view.optString("kind") == kind && revision.optLong("latest_seq", -1L) >= 0L && revision.optString("stream_epoch").isNotBlank() &&
            params.keys().asSequence().all { it in allowed } &&
            (kind != "REPORTER" || params.optString("include_overdue") in setOf("0", "1")) &&
            expected.all { (key, value) -> params.optString(key) == value }
    }

    fun refreshSessionForRelay(): AppSession {
        refreshSession()
        return session ?: throw ApiException(401, "SESSION_REFRESH_FAILED", "Không thể làm mới phiên đăng nhập.")
    }

    private fun refreshSession() {
        val current = session ?: throw ApiException(401, "AUTH_REQUIRED", "Phiên đăng nhập đã hết hạn.")
        val payload = request(
            "POST", "/api/auth/refresh", JSONObject().put("refresh_token", current.refreshToken),
            authorized = false, allowRefreshRetry = false,
        )
        val idToken = payload.optString("id_token")
        val refreshToken = payload.optString("refresh_token")
        if (idToken.isBlank() || refreshToken.isBlank()) {
            updateSession(null)
            throw ApiException(401, "SESSION_REFRESH_FAILED", "Không thể làm mới phiên đăng nhập.")
        }
        payload.optJSONObject("operating_window")?.let { lastOperatingWindow = parseOperatingWindow(it) }
        updateSession(
            current.copy(
                idToken = idToken,
                refreshToken = refreshToken,
                relayCustomToken = payload.optString("firebase_custom_token").takeIf { it.isNotBlank() },
            )
        )
    }

    private fun request(
        method: String,
        path: String,
        body: JSONObject? = null,
        authorized: Boolean = true,
        allowRefreshRetry: Boolean = true,
    ): JSONObject {
        val current = session
        if (authorized && current == null) throw ApiException(401, "AUTH_REQUIRED", "Chưa đăng nhập.")
        val operation = D173CommandTransport.operation(method, path)
        val intent = if (method == "POST" && operation != null && body != null && current != null) {
            intents.begin(intentOwner(current), operation, body, body.optString("d173_request_id").ifBlank { body.optString("request_id").ifBlank { UUID.randomUUID().toString() } })
                .also { body.put("request_id", it.requestId).put("d173_request_id", it.requestId) }
        } else null
        // R3 quiet window: last responsible moment before the HTTP request, so every
        // trigger path is covered. Durable local recording already happened; an ACK for
        // a request that already left is parsed from its response and is never held.
        if (LogUploadQuietHours.shouldHold(method, path, LogUploadQuietHours.nowMs())) {
            throw LogUploadQuietHours.HeldException()
        }
        val response = try {
            if (authorized && current != null) commands.execute(method, path, body, current) {
                execute(method, path, body, current.idToken)
            } else execute(method, path, body, null)
        } catch (error: Exception) {
            if (intent != null && session === current) throw ApiException(0, "UNKNOWN_MUTATION_OUTCOME", "Chưa xác minh kết quả thao tác. Vui lòng thử lại chính thao tác vừa gửi.")
            throw error
        }
        if (authorized && session !== current) throw IllegalStateException("SESSION_CHANGED")
        if (response.first == 401 && authorized && allowRefreshRetry && current?.refreshToken?.isNotBlank() == true) {
            refreshSession()
            return request(method, path, body, authorized = true, allowRefreshRetry = false)
        }
        val payload = try { parsePayload(response.second) } catch (error: Exception) {
            if (intent != null) throw ApiException(response.first, "UNKNOWN_MUTATION_OUTCOME", "Chưa xác minh kết quả thao tác. Vui lòng thử lại chính thao tác vừa gửi.")
            throw error
        }
        if (intent != null && payload.length() == 0) throw ApiException(response.first, "UNKNOWN_MUTATION_OUTCOME", "Chưa xác minh kết quả thao tác. Vui lòng thử lại chính thao tác vừa gửi.")
        if (intent != null) intents.settle(intent, response.first)
        if (response.first !in 200..299) {
            val code = payload.optString("error", "HTTP_${response.first}")
            // D166: no new network/storage write and never record response body.
            // Classify known Picker-result failures in the existing RAM audit.
            if (path.startsWith("/api/picker/results")) {
                try { D166UsageAudit.recordPickerResultError(response.first, code) } catch (_: Exception) { }
            }
            val message = payload.optString("message").ifBlank { code }
            if (response.first == 401) updateSession(null)
            throw ApiException(response.first, code, message)
        }
        return payload
    }

    private fun execute(method: String, path: String, body: JSONObject?, token: String?): Pair<Int, String> {
        val connection = (URL("$baseUrl$path").openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 10_000
            readTimeout = 30_000
            instanceFollowRedirects = true
            setRequestProperty("Accept", "application/json")
            setRequestProperty("User-Agent", userAgent)
            if (!token.isNullOrBlank()) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        val metricStart = android.os.SystemClock.elapsedRealtime()
        var metricStatus = 0
        return try {
            if (body != null) connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val code = connection.responseCode
            metricStatus = code
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            code to stream?.bufferedReader()?.use { it.readText() }.orEmpty()
        } finally {
            try { D166UsageAudit.recordApi(method, path, metricStatus, android.os.SystemClock.elapsedRealtime() - metricStart) } catch (_: Exception) { }
            connection.disconnect()
        }
    }

    private fun parsePayload(text: String): JSONObject = try {
        if (text.isBlank()) JSONObject() else JSONObject(text)
    } catch (_: Exception) {
        throw IllegalStateException("API trả dữ liệu không hợp lệ.")
    }

    private fun nullable(objectValue: JSONObject, key: String): String? =
        objectValue.optString(key).takeIf { it.isNotBlank() && it != "null" }

    private fun enc(value: String): String = URLEncoder.encode(value, StandardCharsets.UTF_8.toString())
}
