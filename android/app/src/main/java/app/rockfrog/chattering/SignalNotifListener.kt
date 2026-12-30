package app.rockfrog.chattering

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import okhttp3.MediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Android NotificationListenerService for Chattering Signals (design/118).
 *
 * Captures notifications from allowed apps on the user's phone (e.g. X, SMS/Messages,
 * WhatsApp, Messenger, Slack, Gmail, GitHub, Prolific, Shopify) into Chattering's
 * personal Signals database so they serve both as searchable context and as triggers
 * for Autonomous Persistent Systems.
 *
 * Hard invariants:
 *  - Opt-in (`signals_notif_enabled` pref, default false until enabled by the user).
 *  - Never captures Chattering's own package (`app.rockfrog.chattering`) — zero feedback loops.
 *  - Extracts MessagingStyle conversation lines when present so multi-message SMS/WhatsApp/Slack
 *    notifications capture real messages rather than "3 new messages".
 *  - Offline-safe: spools JSON envelopes into `filesDir/signal-spool/` and flushes to
 *    `/api/signals/ingest` when the configured Chattering server is reachable, or lets
 *    the WebView drain them over Anywhere when away from home.
 */
class SignalNotifListener : NotificationListenerService() {

    companion object {
        private const val PREF_ENABLED = "signals_notif_enabled"
        private const val PREF_MODE = "signals_notif_mode" // "allowlist" or "blocklist"
        private const val PREF_PACKAGES = "signals_notif_packages"
        private const val PREF_SYNC_ORIGIN = "meetings_sync_origin"
        private const val PREF_SYNC_COOKIE = "meetings_sync_cookie"
        private const val MAX_SPOOL_FILES = 300

        private val DEFAULT_ALLOWLIST = listOf(
            "com.twitter.android",
            "com.Slack",
            "com.google.android.gm",
            "com.google.android.apps.messaging",
            "com.samsung.android.messaging",
            "com.whatsapp",
            "com.facebook.orca",
            "com.github.android",
            "com.shopify.mobile",
        )

        private val uploadExec = Executors.newSingleThreadExecutor()
        private val httpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .build()

        private fun prefs(ctx: Context) = ctx.getSharedPreferences("chattering", Context.MODE_PRIVATE)
        private fun spoolDir(ctx: Context) = File(ctx.filesDir, "signal-spool").apply { mkdirs() }

        fun isPermissionGranted(ctx: Context): Boolean {
            val flat = Settings.Secure.getString(ctx.contentResolver, "enabled_notification_listeners") ?: return false
            val me = ComponentName(ctx, SignalNotifListener::class.java).flattenToString()
            return flat.split(':').any { it.equals(me, ignoreCase = true) }
        }

        fun openPermissionSettings(ctx: Context) {
            val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
        }

        fun isEnabled(ctx: Context): Boolean = prefs(ctx).getBoolean(PREF_ENABLED, false)

        fun setEnabled(ctx: Context, on: Boolean) {
            prefs(ctx).edit().putBoolean(PREF_ENABLED, on).apply()
            if (on) flushSpoolAsync(ctx)
        }

        fun getFilterMode(ctx: Context): String =
            if (prefs(ctx).getString(PREF_MODE, "allowlist") == "blocklist") "blocklist" else "allowlist"

        fun getPackages(ctx: Context): List<String> {
            val raw = prefs(ctx).getString(PREF_PACKAGES, null) ?: return DEFAULT_ALLOWLIST
            return raw.split('\n', ',').map { it.trim() }.filter { it.isNotEmpty() }
        }

        fun setFilter(ctx: Context, enabled: Boolean, mode: String, packages: List<String>) {
            val cleanMode = if (mode == "blocklist") "blocklist" else "allowlist"
            val cleanPkgs = packages.map { it.trim() }.filter { it.isNotEmpty() && it != ctx.packageName }.distinct()
            prefs(ctx).edit()
                .putBoolean(PREF_ENABLED, enabled)
                .putString(PREF_MODE, cleanMode)
                .putString(PREF_PACKAGES, cleanPkgs.joinToString("\n"))
                .apply()
            if (enabled) flushSpoolAsync(ctx)
        }

        fun statusJson(ctx: Context): String {
            val spooled = spoolDir(ctx).listFiles()?.count { it.name.endsWith(".json") } ?: 0
            return JSONObject()
                .put("permissionGranted", isPermissionGranted(ctx))
                .put("enabled", isEnabled(ctx))
                .put("mode", getFilterMode(ctx))
                .put("packages", JSONArray(getPackages(ctx)))
                .put("spooledCount", spooled)
                .put("device", Build.MODEL ?: "Android")
                .toString()
        }

        /** Drain spooled items via WebView bridge (used when phone is connected over Anywhere relay). */
        fun drainSpoolJson(ctx: Context, limit: Int = 50): String {
            val files = (spoolDir(ctx).listFiles() ?: emptyArray())
                .filter { it.name.endsWith(".json") }
                .sortedBy { it.name }
                .take(limit)
            val arr = JSONArray()
            for (f in files) {
                try {
                    val obj = JSONObject(f.readText())
                    arr.put(JSONObject().put("file", f.name).put("signal", obj))
                } catch (_: Throwable) {
                    f.delete()
                }
            }
            return arr.toString()
        }

        fun ackSpoolFiles(ctx: Context, names: List<String>) {
            val dir = spoolDir(ctx)
            for (n in names) {
                val safe = File(n).name
                if (safe.endsWith(".json")) File(dir, safe).delete()
            }
        }

        fun flushSpoolAsync(ctx: Context) {
            val appCtx = ctx.applicationContext
            uploadExec.execute { flushSpoolBlocking(appCtx) }
        }

        private fun flushSpoolBlocking(ctx: Context) {
            val p = prefs(ctx)
            val origin = (p.getString(PREF_SYNC_ORIGIN, null) ?: "").trim().trimEnd('/')
            val cookie = (p.getString(PREF_SYNC_COOKIE, null) ?: "").trim()
            if (origin.isEmpty() || !origin.startsWith("http")) return
            val dir = spoolDir(ctx)
            val files = (dir.listFiles() ?: emptyArray())
                .filter { it.name.endsWith(".json") }
                .sortedBy { it.name }
                .take(40)
            if (files.isEmpty()) return

            val items = JSONArray()
            val sentFiles = mutableListOf<File>()
            for (f in files) {
                try {
                    items.put(JSONObject(f.readText()))
                    sentFiles.add(f)
                } catch (_: Throwable) {
                    f.delete()
                }
            }
            if (items.length() == 0) return

            try {
                val bodyJson = JSONObject().put("items", items).toString()
                val reqBuilder = Request.Builder()
                    .url("$origin/api/signals/ingest")
                    .header("Origin", origin)
                    .post(RequestBody.create(MediaType.parse("application/json; charset=utf-8"), bodyJson))
                if (cookie.isNotEmpty()) reqBuilder.header("Cookie", cookie)
                httpClient.newCall(reqBuilder.build()).execute().use { resp ->
                    if (resp.isSuccessful) {
                        for (f in sentFiles) f.delete()
                    }
                }
            } catch (_: Throwable) {
                // Keep spooled files for retry on next notification or WebView drain
            }
        }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        val ctx = applicationContext
        if (!isEnabled(ctx)) return
        val pkg = sbn.packageName ?: return
        // Hard self-loop guard: never capture Chattering's own notifications or system UI noise
        if (pkg == ctx.packageName || pkg == "android" || pkg == "com.android.systemui") return
        val notif = sbn.notification ?: return
        // Skip ongoing foreground-service status bars (music player, VPN, calls in progress)
        if ((notif.flags and Notification.FLAG_ONGOING_EVENT) != 0) return
        if ((notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return

        val mode = getFilterMode(ctx)
        val pkgs = getPackages(ctx)
        val inList = pkgs.any { it.equals(pkg, ignoreCase = true) }
        if (mode == "allowlist" && !inList) return
        if (mode == "blocklist" && inList) return

        val extras = notif.extras ?: return
        val title = (extras.getCharSequence(Notification.EXTRA_TITLE) ?: "").toString().trim()
        val subText = (extras.getCharSequence(Notification.EXTRA_SUB_TEXT) ?: "").toString().trim()
        val convTitle = (extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE) ?: "").toString().trim()
        val bigText = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: "").toString().trim()
        val text = (extras.getCharSequence(Notification.EXTRA_TEXT) ?: "").toString().trim()

        // Extract MessagingStyle messages when present (SMS, WhatsApp, Messenger, Slack)
        val msgLines = mutableListOf<String>()
        try {
            @Suppress("DEPRECATION")
            val parcels = extras.getParcelableArray(Notification.EXTRA_MESSAGES)
            if (parcels != null) {
                for (item in parcels) {
                    val b = item as? android.os.Bundle ?: continue
                    val sender = (b.getCharSequence("sender") ?: "").toString().trim()
                    val mtext = (b.getCharSequence("text") ?: "").toString().trim()
                    if (mtext.isNotEmpty()) {
                        msgLines.add(if (sender.isNotEmpty()) "$sender: $mtext" else mtext)
                    }
                }
            }
        } catch (_: Throwable) {}

        val body = when {
            msgLines.isNotEmpty() -> msgLines.joinToString("\n")
            bigText.isNotEmpty() -> bigText
            else -> text
        }
        if (title.isEmpty() && body.isEmpty()) return

        val appLabel = try {
            val pm = ctx.packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        } catch (_: PackageManager.NameNotFoundException) {
            pkg
        }

        val deviceName = Build.MODEL ?: "Android"
        val tsIso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }.format(Date(sbn.postTime))

        val mappedSource = when {
            pkg.contains("messaging", ignoreCase = true) || pkg.contains("sms", ignoreCase = true) -> "sms"
            else -> "android"
        }

        val dedupeRaw = "$pkg|${sbn.tag ?: ""}|$title|${body.take(160)}|${sbn.postTime / 30000L}"
        val dedupeHash = MessageDigest.getInstance("SHA-256")
            .digest(dedupeRaw.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
            .take(24)

        val signal = JSONObject()
            .put("source", mappedSource)
            .put("connectorId", "android:$deviceName")
            .put("account", deviceName)
            .put("ts", tsIso)
            .put("sender", if (title.isNotEmpty()) title else appLabel)
            .put("senderId", pkg)
            .put("channel", if (convTitle.isNotEmpty()) "$appLabel · $convTitle" else appLabel)
            .put("threadId", "android:$pkg:${(convTitle.ifEmpty { title.ifEmpty { sbn.key } }).take(80)}")
            .put("title", if (convTitle.isNotEmpty()) "$convTitle · $title" else (title.ifEmpty { appLabel }))
            .put("body", body)
            .put("trust", "external")
            .put("dedupeKey", "and:$pkg:$dedupeHash")
            .put("raw", JSONObject()
                .put("package", pkg)
                .put("appLabel", appLabel)
                .put("subText", subText)
                .put("device", deviceName)
                .put("postTime", sbn.postTime))

        try {
            val dir = spoolDir(ctx)
            val existing = dir.listFiles()?.filter { it.name.endsWith(".json") }?.sortedBy { it.name } ?: emptyList()
            if (existing.size >= MAX_SPOOL_FILES) {
                existing.take(existing.size - MAX_SPOOL_FILES + 1).forEach { it.delete() }
            }
            val outFile = File(dir, "${sbn.postTime}-$dedupeHash.json")
            outFile.writeText(signal.toString())
        } catch (_: Throwable) {}

        flushSpoolAsync(ctx)
    }
}
