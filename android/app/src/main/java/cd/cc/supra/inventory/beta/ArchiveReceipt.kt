package cd.cc.supra.inventory.beta

import org.json.JSONObject
import java.security.MessageDigest
import java.time.Instant

/** Client-side terminal acknowledgement rules for runtime-log retention. */
object ArchiveReceipt {
    private fun text(value: String): String = value.trim()

    private fun validStoredAt(value: String): Boolean = try {
        Instant.parse(value)
        true
    } catch (_: Exception) {
        false
    }

    fun contentSha256(payload: JSONObject): String = MessageDigest.getInstance("SHA-256")
        .digest(payload.toString().toByteArray(Charsets.UTF_8))
        .joinToString("") { byte -> "%02x".format(byte) }

    fun isTerminal(
        response: JSONObject,
        expectedBundleId: String,
        expectedContentSha256: String = "",
        launcher: Boolean = false,
    ): Boolean {
        if (response.optInt("receipt_version", 0) == 2) {
            val v2 = response.optString("status") == "ARCHIVE_SYNCED" &&
                response.optBoolean("durable", false) &&
                text(response.optString("bundle_id")) == text(expectedBundleId) &&
                text(response.optString("receipt_id")).isNotEmpty() &&
                validStoredAt(text(response.optString("stored_at")))
            val contentMatches = expectedContentSha256.isBlank() ||
                text(response.optString("content_sha256")) == text(expectedContentSha256)
            return v2 && contentMatches && (!launcher ||
                (response.optBoolean("archived", false) && response.optBoolean("content_verified", false)))
        }

        return false
    }
}
