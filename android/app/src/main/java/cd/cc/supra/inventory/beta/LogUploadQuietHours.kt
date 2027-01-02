package cd.cc.supra.inventory.beta

import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId

/**
 * R3 Owner quiet window (2027-01-02) for runtime-log uploads.
 *
 * Between 00:00 (inclusive) and 05:00 (exclusive) Asia/Ho_Chi_Minh no NEW
 * log-upload request may be started by the app. The window covers every trigger
 * path - startup, mid-batch, manual send, retry, flush, crash recovery, logout,
 * onPause/onStop, the background worker and replay - because the single gate
 * lives in InventoryApi.request() immediately before the HTTP call.
 *
 * Deliberately NOT gated: durable local recording (it is written before the
 * gate), applying an ACK/receipt for a request that already left, audit,
 * log view/download and all business traffic.
 *
 * Pure functions only, so the window is unit-testable off-device. The zone is
 * explicit: the device default zone must never decide this. Nothing is queued
 * and nothing wakes at 05:00, so the withheld work is delivered by the next
 * ordinary turn - no simultaneous flush and no per-missed-schedule replay.
 */
object LogUploadQuietHours {
    /** Fixed window zone; never ZoneId.systemDefault(). */
    val ZONE: ZoneId = ZoneId.of("Asia/Ho_Chi_Minh")

    /** 00:00 inclusive. */
    val START: LocalTime = LocalTime.MIDNIGHT

    /** 05:00 exclusive. */
    val END: LocalTime = LocalTime.of(5, 0)

    /** The only endpoint that starts a new log-upload request. */
    const val RUNTIME_LOG_UPLOAD_PATH = "/api/logs/upload"

    /** Test seam only; production always reads the system clock. */
    @Volatile
    var nowOverrideMs: Long? = null

    fun nowMs(): Long = nowOverrideMs ?: System.currentTimeMillis()

    fun isWithinWindow(instant: Instant): Boolean {
        val local = instant.atZone(ZONE).toLocalTime()
        return local >= START && local < END
    }

    fun isWithinWindow(epochMillis: Long): Boolean = isWithinWindow(Instant.ofEpochMilli(epochMillis))

    /**
     * True means "do not start this request now". Only the runtime-log upload
     * POST is held; receipts, audits, downloads and business calls never are.
     */
    fun shouldHold(method: String, path: String, epochMillis: Long): Boolean =
        method.equals("POST", ignoreCase = true) &&
            path.substringBefore('?') == RUNTIME_LOG_UPLOAD_PATH &&
            isWithinWindow(epochMillis)

    const val HELD_MESSAGE = "Ngoài giờ gửi log 00:00-05:00 (Asia/Ho_Chi_Minh); log được giữ trên máy và gửi ở lượt kế tiếp."

    /** Thrown instead of sending; the caller keeps its durable local record. */
    class HeldException : Exception(HELD_MESSAGE)
}
