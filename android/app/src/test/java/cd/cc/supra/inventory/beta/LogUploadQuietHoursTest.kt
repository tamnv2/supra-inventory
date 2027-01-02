package cd.cc.supra.inventory.beta

import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetSocketAddress
import java.time.Instant
import java.time.LocalDateTime
import java.util.TimeZone
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * R3 quiet window (00:00-05:00 Asia/Ho_Chi_Minh, Owner rule 2027-01-02).
 *
 * Proves both exact boundaries, a device zone that is not Vietnam, mid-batch
 * blocking, that an already-sent bundle's ACK is still applied, and that the
 * real gate in InventoryApi.request() stops the HTTP POST while leaving
 * business traffic alone. No device and no real network: the POST target is a
 * loopback test server.
 */
class LogUploadQuietHoursTest {

    private var server: HttpServer? = null
    private val posts = AtomicInteger(0)
    private val requestLines = CopyOnWriteArrayList<String>()
    private var originalZone: TimeZone? = null
    private var originalOverride: Long? = null

    @Before
    fun setUp() {
        originalZone = TimeZone.getDefault()
        originalOverride = LogUploadQuietHours.nowOverrideMs
        val http = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        http.createContext("/") { exchange ->
            requestLines.add(exchange.requestMethod + " " + exchange.requestURI.path)
            if (exchange.requestMethod == "POST" &&
                exchange.requestURI.path == LogUploadQuietHours.RUNTIME_LOG_UPLOAD_PATH
            ) {
                posts.incrementAndGet()
            }
            val body = "{\"is_open\":true,\"server_now_ms\":1}".toByteArray()
            exchange.sendResponseHeaders(200, body.size.toLong())
            exchange.responseBody.use { it.write(body) }
        }
        http.start()
        server = http
    }

    @After
    fun tearDown() {
        LogUploadQuietHours.nowOverrideMs = originalOverride
        server?.stop(0)
        originalZone?.let { TimeZone.setDefault(it) }
    }

    private fun atVn(hour: Int, minute: Int, second: Int, day: Int = 2): Instant =
        LocalDateTime.of(2027, 1, day, hour, minute, second)
            .atZone(LogUploadQuietHours.ZONE).toInstant()

    private fun authorizedApi(): InventoryApi {
        val api = InventoryApi("http://127.0.0.1:" + server!!.address.port, "r3-quiet-hours-test") {}
        api.restoreSession(
            AppSession(
                idToken = "test-id-token",
                refreshToken = "",
                userId = "user-r3",
                displayName = "R3 Test",
                role = "PICKER",
                employeeCode = null,
            )
        )
        return api
    }

    private fun upload(api: InventoryApi): Throwable? = try {
        api.uploadRuntimeLog(
            severity = "INFO",
            reason = "manual_send",
            generatedAt = "2027-01-02T02:00:00Z",
            device = JSONObject().put("device_id", "test-device"),
            payload = JSONObject().put("format", "supra-inventory-support-v2"),
            bundleId = "bundle-r3-test",
            boundaryId = "android:manual_send:bundle-r3-test",
            traceId = "android:manual_send:bundle-r3-test",
        )
        null
    } catch (error: Throwable) {
        error
    }

    @Test
    fun twentyThreeFiftyNineFiftyNineIsNormal() {
        assertFalse(LogUploadQuietHours.isWithinWindow(atVn(23, 59, 59)))
        assertFalse(
            LogUploadQuietHours.shouldHold("POST", "/api/logs/upload", atVn(23, 59, 59).toEpochMilli()),
        )
    }

    @Test
    fun midnightIsQuiet() {
        assertTrue(LogUploadQuietHours.isWithinWindow(atVn(0, 0, 0)))
        assertTrue(
            LogUploadQuietHours.shouldHold("POST", "/api/logs/upload", atVn(0, 0, 0).toEpochMilli()),
        )
    }

    @Test
    fun fourFiftyNineFiftyNineIsQuiet() {
        assertTrue(LogUploadQuietHours.isWithinWindow(atVn(4, 59, 59)))
    }

    @Test
    fun fiveOClockIsNormalAgain() {
        assertFalse(LogUploadQuietHours.isWithinWindow(atVn(5, 0, 0)))
        assertFalse(
            LogUploadQuietHours.shouldHold("POST", "/api/logs/upload", atVn(5, 0, 0).toEpochMilli()),
        )
    }

    @Test
    fun deviceZoneOutsideVietnamDoesNotChangeTheWindow() {
        for (deviceZone in listOf("UTC", "America/New_York", "Europe/Berlin", "Asia/Tokyo")) {
            TimeZone.setDefault(TimeZone.getTimeZone(deviceZone))
            assertTrue(deviceZone + " holds at 00:00 VN", LogUploadQuietHours.isWithinWindow(atVn(0, 0, 0)))
            assertTrue(deviceZone + " holds at 04:59:59 VN", LogUploadQuietHours.isWithinWindow(atVn(4, 59, 59)))
            assertFalse(deviceZone + " idle at 05:00 VN", LogUploadQuietHours.isWithinWindow(atVn(5, 0, 0)))
            assertFalse(deviceZone + " idle at 23:59:59 VN", LogUploadQuietHours.isWithinWindow(atVn(23, 59, 59)))
        }
    }

    @Test
    fun midBatchEveryRemainingItemIsHeld() {
        var dispatched = 0
        for (item in listOf("mid-batch-1", "mid-batch-2", "mid-batch-3", "mid-batch-4")) {
            val held = LogUploadQuietHours.shouldHold(
                "POST", "/api/logs/upload", atVn(4, 59, 59).toEpochMilli(),
            )
            assertTrue("quiet hours must hold " + item, held)
            if (!held) dispatched++
        }
        assertEquals("no item of an in-flight batch may be sent in the window", 0, dispatched)
        // The only turn after 05:00 that sends is the next NORMAL one; the gate
        // itself replays nothing, so a single normal turn is admitted and the
        // remaining items still need their own later turns.
        assertFalse(
            LogUploadQuietHours.shouldHold("POST", "/api/logs/upload", atVn(5, 0, 0).toEpochMilli()),
        )
        assertFalse(
            LogUploadQuietHours.shouldHold("POST", "/api/logs/upload", atVn(23, 59, 59).toEpochMilli()),
        )
    }

    @Test
    fun gateHoldsOnlyTheLogUploadRequest() {
        val quiet = atVn(2, 0, 0).toEpochMilli()
        assertTrue(LogUploadQuietHours.shouldHold("POST", "/api/logs/upload", quiet))
        assertTrue(LogUploadQuietHours.shouldHold("post", "/api/logs/upload?retry=1", quiet))
        assertFalse("a receipt read is not an upload", LogUploadQuietHours.shouldHold("GET", "/api/logs/upload", quiet))
        assertFalse("a receipt read is not an upload", LogUploadQuietHours.shouldHold("GET", "/api/logs/upload/status", quiet))
        assertFalse("business traffic is never held", LogUploadQuietHours.shouldHold("POST", "/api/reporter/batches/resolve", quiet))
        assertFalse("business traffic is never held", LogUploadQuietHours.shouldHold("POST", "/api/picker/reports", quiet))
        assertFalse("audit/status traffic is never held", LogUploadQuietHours.shouldHold("GET", "/api/auth/android-window", quiet))
    }

    @Test
    fun alreadySentBundleAckIsStillAppliedInsideTheWindow() {
        val bundleId = "0123456789abcdef0123456789abcdef"
        val payload = JSONObject().put("format", "supra-inventory-support-v2")
        val receipt = JSONObject()
            .put("receipt_version", 2)
            .put("status", "ARCHIVE_SYNCED")
            .put("durable", true)
            .put("archived", true)
            .put("content_verified", true)
            .put("bundle_id", bundleId)
            .put("content_sha256", ArchiveReceipt.contentSha256(payload))
            .put("receipt_id", "receipt-r3-test")
            .put("stored_at", "2027-01-01T16:58:00Z")
        LogUploadQuietHours.nowOverrideMs = atVn(2, 0, 0).toEpochMilli()
        assertTrue("02:00 is inside the window", LogUploadQuietHours.isWithinWindow(LogUploadQuietHours.nowMs()))
        assertTrue(
            "an ACK for a request that already left must still be applied",
            ArchiveReceipt.isTerminal(receipt, bundleId, ArchiveReceipt.contentSha256(payload)),
        )
    }

    @Test
    fun realGateStopsTheHttpPostDuringTheWindow() {
        LogUploadQuietHours.nowOverrideMs = atVn(2, 0, 0).toEpochMilli()
        val error = upload(authorizedApi())
        assertTrue("expected the quiet-hours hold, got " + error, error is LogUploadQuietHours.HeldException)
        assertEquals("no HTTP request may leave during the window", 0, posts.get())
        assertTrue("the gate must fire before any I/O", requestLines.isEmpty())
    }

    @Test
    fun realGateLetsTheSameUploadGoOutsideTheWindow() {
        LogUploadQuietHours.nowOverrideMs = atVn(5, 0, 0).toEpochMilli()
        val error = upload(authorizedApi())
        assertFalse("the upload must not be held at 05:00", error is LogUploadQuietHours.HeldException)
    }

    @Test
    fun businessTrafficIsNotHeld() {
        LogUploadQuietHours.nowOverrideMs = atVn(3, 30, 0).toEpochMilli()
        val error = try {
            authorizedApi().getAndroidOperatingWindow()
            null
        } catch (caught: Throwable) {
            caught
        }
        assertFalse("a business call must never meet the log-upload gate", error is LogUploadQuietHours.HeldException)
    }
}
