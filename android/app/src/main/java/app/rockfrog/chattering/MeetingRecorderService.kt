package app.rockfrog.chattering

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioRecord
import android.media.MediaRecorder
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import okhttp3.MediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import org.json.JSONArray
import org.json.JSONObject
import rikka.shizuku.Shizuku
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import kotlin.math.sqrt

/**
 * Local dual-track call & meeting recorder for Chattering Android (design/117).
 *
 * Two capture tiers:
 *  1. Privileged dual-track via Shizuku (MeetingShizukuService, uid 2000):
 *     auto-detects cellular calls (VOICE_UPLINK + VOICE_DOWNLINK) and VoIP calls
 *     (Messenger, WhatsApp, Zoom, Meet, Slack Huddle, Discord via AudioPolicy
 *     LOOP_BACK|RENDER + MIC) without speakerphone or announcements.
 *  2. Standard foreground microphone (works with screen locked even without Shizuku):
 *     for in-person / room / coffee-shop meetings started manually.
 *
 * Audio chunks are segmented locally (adaptive VAD) and spooled to private app
 * storage (`filesDir/meeting-spool/`) so offline / tunnelled sessions never lose
 * a recording. Uploads go directly to the configured Chattering server when
 * reachable, or drain through the WebView bridge when connected over Anywhere.
 */
class MeetingRecorderService : Service() {

    companion object {
        private const val CH_STANDBY = "meetings_standby"
        private const val CH_RECORDING = "meetings_recording"
        private const val NOTIF_ID = 42
        private const val PREF_AUTO_RECORD = "meetings_auto_record"
        private const val PREF_SYNC_ORIGIN = "meetings_sync_origin"
        private const val PREF_SYNC_COOKIE = "meetings_sync_cookie"
        private const val ACTION_START_MANUAL = "app.rockfrog.chattering.MEETING_START"
        private const val ACTION_STOP = "app.rockfrog.chattering.MEETING_STOP"
        private const val ACTION_DISCARD = "app.rockfrog.chattering.MEETING_DISCARD"
        private const val ACTION_WATCH = "app.rockfrog.chattering.MEETING_WATCH"
        private const val EXTRA_TITLE = "title"
        private const val RATE = 16000
        private const val BYTES_PER_SEC = RATE * 2
        private const val CALL_END_GRACE_MS = 10_000L
        const val SHIZUKU_PERMISSION_CODE = 4217

        @Volatile var instance: MeetingRecorderService? = null; private set

        private fun prefs(ctx: Context) = ctx.getSharedPreferences("chattering", Context.MODE_PRIVATE)

        fun isAutoRecordEnabled(ctx: Context): Boolean = prefs(ctx).getBoolean(PREF_AUTO_RECORD, true)

        fun setAutoRecordEnabled(ctx: Context, on: Boolean) {
            prefs(ctx).edit().putBoolean(PREF_AUTO_RECORD, on).apply()
            if (on) startWatcher(ctx) else instance?.refreshStandbyState()
        }

        fun syncPageAuth(ctx: Context, origin: String, cookie: String) {
            val clean = origin.trim().trimEnd('/')
            if (clean.startsWith("http://") || clean.startsWith("https://")) {
                prefs(ctx).edit()
                    .putString(PREF_SYNC_ORIGIN, clean)
                    .putString(PREF_SYNC_COOKIE, cookie)
                    .apply()
                instance?.kickUploadQueue(force = true)
            }
        }

        fun isShizukuInstalled(ctx: Context): Boolean = try {
            ctx.packageManager.getPackageInfo("moe.shizuku.privileged.api", 0)
            true
        } catch (_: Throwable) { false }

        /**
         * Samsung One UI's Deep Sleeping Apps puts idle apps into
         * COMPONENT_ENABLED_STATE_DISABLED_UNTIL_USED (`ApplicationInfo.enabled == false`),
         * which hides Shizuku's ContentProvider and causes its RequestPermissionActivity
         * to crash with "binder haven't been received".
         */
        fun isShizukuSleeping(ctx: Context): Boolean = try {
            !ctx.packageManager.getApplicationInfo("moe.shizuku.privileged.api", 0).enabled
        } catch (_: Throwable) { false }

        fun hasWriteSecureSettings(ctx: Context): Boolean =
            ctx.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED

        /** Keep Wireless debugging on when Wi-Fi is available (if WRITE_SECURE_SETTINGS was granted once via adb). */
        fun ensureWirelessDebuggingOnWifi(ctx: Context) {
            if (!hasWriteSecureSettings(ctx)) return
            try {
                val cm = ctx.getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
                val caps = cm.getNetworkCapabilities(cm.activeNetwork)
                val onWifi = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
                if (!onWifi) return
                val cur = Settings.Global.getInt(ctx.contentResolver, "adb_wifi_enabled", 0)
                if (cur != 1) {
                    Settings.Global.putInt(ctx.contentResolver, "adb_wifi_enabled", 1)
                }
            } catch (_: Throwable) {}
        }

        fun startIfEnabled(ctx: Context) {
            ensureWirelessDebuggingOnWifi(ctx)
            if (isAutoRecordEnabled(ctx) && isShizukuInstalled(ctx)) {
                startWatcher(ctx)
            }
        }

        fun startWatcher(ctx: Context) {
            try {
                val i = Intent(ctx, MeetingRecorderService::class.java).setAction(ACTION_WATCH)
                ctx.startForegroundService(i)
            } catch (_: Throwable) {}
        }

        fun startManual(ctx: Context, title: String = "In-person meeting") {
            try {
                val i = Intent(ctx, MeetingRecorderService::class.java)
                    .setAction(ACTION_START_MANUAL)
                    .putExtra(EXTRA_TITLE, title)
                ctx.startForegroundService(i)
            } catch (_: Throwable) {}
        }

        fun stopRecording(ctx: Context, discard: Boolean = false) {
            try {
                val i = Intent(ctx, MeetingRecorderService::class.java)
                    .setAction(if (discard) ACTION_DISCARD else ACTION_STOP)
                ctx.startService(i)
            } catch (_: Throwable) {}
        }

        fun statusJson(ctx: Context): String {
            val svc = instance
            val shizukuInstalled = isShizukuInstalled(ctx)
            val shizukuRunning = try { Shizuku.pingBinder() } catch (_: Throwable) { false }
            val shizukuPermitted = shizukuRunning && try {
                Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
            } catch (_: Throwable) { false }
            val j = JSONObject()
                .put("supported", true)
                .put("machine", (Build.MODEL ?: "Android").trim())
                .put("shizukuInstalled", shizukuInstalled)
                .put("shizukuSleeping", shizukuInstalled && isShizukuSleeping(ctx))
                .put("shizukuRunning", shizukuRunning)
                .put("shizukuPermitted", shizukuPermitted)
                .put("shizukuBound", svc?.shizukuCapture != null)
                .put("writeSecureSettings", hasWriteSecureSettings(ctx))
                .put("autoRecord", isAutoRecordEnabled(ctx))
                .put("mode", svc?.mode ?: "idle")
                .put("captureKind", svc?.activeSession?.captureKind ?: "")
                .put("sourceApp", svc?.activeSession?.sourceApp ?: JSONObject.NULL)
                .put("title", svc?.activeSession?.title ?: JSONObject.NULL)
                .put("meetingId", svc?.activeSession?.remoteId ?: JSONObject.NULL)
                .put("localId", svc?.activeSession?.localId ?: JSONObject.NULL)
                .put("startedAt", svc?.activeSession?.startedAt ?: JSONObject.NULL)
                .put("queuedChunks", svc?.pendingSpoolCount() ?: countSpoolFiles(ctx))
                .put("pendingSessions", countPendingSessions(ctx))
                .put("canUploadDirect", svc?.canUploadDirectNow() ?: false)
                .put("bgUploader", true)
                .put("bgUploadState", svc?.anywhereUploader?.state ?: "idle")
                .put("suppressedCallKind", svc?.suppressedCallKind ?: JSONObject.NULL)
                .put("lastError", svc?.lastError ?: "")
            return j.toString()
        }

        private fun spoolRoot(ctx: Context): File = File(ctx.filesDir, "meeting-spool").apply { mkdirs() }

        private fun countSpoolFiles(ctx: Context): Int = try {
            spoolRoot(ctx).listFiles()?.sumOf { dir ->
                val pcms = dir.listFiles()?.count { it.name.endsWith(".pcm") } ?: 0
                val mf = File(dir, "meta.json")
                val needsFinal = if (mf.exists()) {
                    try {
                        val m = JSONObject(mf.readText())
                        if (m.optBoolean("finished", false) || m.optBoolean("discarded", false)) 1 else 0
                    } catch (_: Throwable) { 0 }
                } else 0
                pcms + needsFinal
            } ?: 0
        } catch (_: Throwable) { 0 }

        private fun countPendingSessions(ctx: Context): Int = try {
            spoolRoot(ctx).listFiles()?.count { dir ->
                dir.isDirectory && File(dir, "meta.json").exists()
            } ?: 0
        } catch (_: Throwable) { 0 }

        fun listPendingSpoolJson(ctx: Context): String {
            val arr = JSONArray()
            val root = spoolRoot(ctx)
            val dirs = root.listFiles()?.filter { it.isDirectory }?.sortedBy { it.name } ?: emptyList()
            for (d in dirs) {
                val metaFile = File(d, "meta.json")
                if (!metaFile.exists()) continue
                try {
                    val meta = JSONObject(metaFile.readText())
                    val chunks = JSONArray()
                    val files = d.listFiles()?.filter { it.name.endsWith(".chunk.json") }?.sortedBy { it.name } ?: emptyList()
                    for (cf in files) {
                        val cj = JSONObject(cf.readText())
                        cj.put("metaName", cf.name)
                        chunks.put(cj)
                    }
                    meta.put("active", instance?.activeSession?.localId == d.name)
                    meta.put("chunks", chunks)
                    arr.put(meta)
                } catch (_: Throwable) {}
            }
            return arr.toString()
        }

        fun readSpoolPcmBase64(ctx: Context, localId: String, pcmName: String): String {
            if (!localId.matches(Regex("[a-zA-Z0-9_-]{3,64}")) || !pcmName.matches(Regex("[a-zA-Z0-9_.-]{3,64}"))) return ""
            val f = File(File(spoolRoot(ctx), localId), pcmName)
            if (!f.exists() || !f.isFile) return ""
            return Base64.encodeToString(f.readBytes(), Base64.NO_WRAP)
        }

        fun ackSpoolChunk(ctx: Context, localId: String, metaName: String, pcmName: String) {
            if (!localId.matches(Regex("[a-zA-Z0-9_-]{3,64}"))) return
            val dir = File(spoolRoot(ctx), localId)
            if (metaName.matches(Regex("[a-zA-Z0-9_.-]{3,64}"))) File(dir, metaName).delete()
            if (pcmName.matches(Regex("[a-zA-Z0-9_.-]{3,64}"))) File(dir, pcmName).delete()
        }

        private val spoolMetaLock = Any()

        fun setSpoolRemoteId(ctx: Context, localId: String, remoteId: String) {
            if (!localId.matches(Regex("[a-zA-Z0-9_-]{3,64}"))) return
            val dir = File(spoolRoot(ctx), localId)
            val mf = File(dir, "meta.json")
            synchronized(spoolMetaLock) {
                instance?.activeSession?.let { if (it.localId == localId) it.remoteId = remoteId }
                if (!mf.exists()) return
                try {
                    val j = JSONObject(mf.readText()).put("remoteId", remoteId)
                    val tmp = File(dir, "meta.json.tmp")
                    tmp.writeText(j.toString())
                    if (!tmp.renameTo(mf)) mf.writeText(j.toString())
                } catch (_: Throwable) {}
            }
            instance?.notifyPageStatus()
        }

        fun ackSpoolSessionDone(ctx: Context, localId: String) {
            if (!localId.matches(Regex("[a-zA-Z0-9_-]{3,64}"))) return
            File(spoolRoot(ctx), localId).deleteRecursively()
        }

        fun handleRemoteStop(ctx: Context, localId: String, remoteId: String?) {
            val svc = instance
            val cur = svc?.activeSession
            if (svc != null && cur != null &&
                (cur.localId == localId || (!remoteId.isNullOrEmpty() && cur.remoteId == remoteId))
            ) {
                android.util.Log.i("MeetingRecorder", "remote stop acknowledged for ${cur.localId} (${cur.remoteId})")
                svc.finishActiveSession(discard = true, manual = true, remoteAlreadyStopped = true)
            }
            if (localId.matches(Regex("[a-zA-Z0-9_-]{3,64}"))) {
                File(spoolRoot(ctx), localId).deleteRecursively()
            }
            svc?.notifyPageStatus()
        }
    }

    private data class RecordingSession(
        val localId: String,
        val spoolDir: File,
        val title: String,
        val sourceApp: String,
        val captureMode: String, // "auto" | "manual"
        val captureKind: String, // "cellular" | "voip" | "room"
        val startedAt: String,
        val sessionStartNanos: Long = SystemClock.elapsedRealtimeNanos(),
        @Volatile var remoteId: String? = null,
        @Volatile var stopped: Boolean = false,
        @Volatile var discarded: Boolean = false,
        @Volatile var seq: Int = 0,
        var micPipeRead: ParcelFileDescriptor? = null,
        var sysPipeRead: ParcelFileDescriptor? = null,
        var micPipeThread: Thread? = null,
        var sysPipeThread: Thread? = null,
        var localMicRecord: AudioRecord? = null,
        var micSegmenter: TrackSegmenter? = null,
        var sysSegmenter: TrackSegmenter? = null,
    )

    private val running = AtomicBoolean(false)
    @Volatile private var mode: String = "idle" // "idle" | "recording"
    @Volatile private var activeSession: RecordingSession? = null
    @Volatile private var shizukuCapture: IMeetingAudioCapture? = null
    @Volatile private var shizukuBindAttemptAt: Long = 0L
    @Volatile private var lastError: String = ""
    @Volatile private var callQuietSince: Long = 0L
    @Volatile private var suppressedCallKind: String? = null
    @Volatile private var suppressedIdleSince: Long = 0L
    @Volatile private var directFailing: Boolean = false

    private val uploaderWake = LinkedBlockingQueue<Boolean>()
    private var watchThread: Thread? = null
    private var uploadThread: Thread? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var netCallback: ConnectivityManager.NetworkCallback? = null

    private var cachedBase = ""
    private var cachedHttp: OkHttpClient? = null
    private val anywhereUploader by lazy {
        AnywhereBgUploader(
            appContext = applicationContext,
            hasPendingWork = { countSpoolFiles(this) > 0 || countPendingSessions(this) > 0 },
            isRecordingNow = { activeSession != null },
            onStateChanged = {
                updateNotification()
                notifyPageStatus()
            },
        )
    }

    private val shizukuArgs by lazy {
        Shizuku.UserServiceArgs(ComponentName(packageName, MeetingShizukuService::class.java.name))
            .daemon(false)
            .processNameSuffix("meeting_audio")
            .debuggable(BuildConfig.DEBUG)
            .version(BuildConfig.VERSION_CODE)
    }

    private val shizukuConn = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            shizukuBindAttemptAt = 0L
            shizukuCapture = if (service != null && service.pingBinder()) IMeetingAudioCapture.Stub.asInterface(service) else null
            updateNotification()
            notifyPageStatus()
        }
        override fun onServiceDisconnected(name: ComponentName?) {
            shizukuBindAttemptAt = 0L
            shizukuCapture = null
            updateNotification()
            notifyPageStatus()
        }
    }

    private val binderReceived = Shizuku.OnBinderReceivedListener {
        tryBindShizuku()
        notifyPageStatus()
    }
    private val binderDead = Shizuku.OnBinderDeadListener {
        shizukuCapture = null
        shizukuBindAttemptAt = 0L
        notifyPageStatus()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        createChannels()
        try {
            Shizuku.addBinderReceivedListenerSticky(binderReceived)
            Shizuku.addBinderDeadListener(binderDead)
        } catch (_: Throwable) {}
        watchNetwork()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_WATCH
        val wantsMicFgs = action == ACTION_START_MANUAL
        enterForeground(recording = (mode == "recording" || wantsMicFgs), includeMicType = wantsMicFgs)

        if (running.compareAndSet(false, true)) {
            watchThread = thread(name = "meeting-watch", isDaemon = true) { watchLoop() }
            uploadThread = thread(name = "meeting-upload", isDaemon = true) { uploadLoop() }
        }

        ensureWirelessDebuggingOnWifi(this)
        tryBindShizuku()

        when (action) {
            ACTION_START_MANUAL -> {
                val title = intent?.getStringExtra(EXTRA_TITLE)?.trim().orEmpty().ifEmpty { "In-person meeting" }
                startManualSession(title)
            }
            ACTION_STOP -> finishActiveSession(discard = false, manual = true)
            ACTION_DISCARD -> finishActiveSession(discard = true, manual = true)
            else -> refreshStandbyState()
        }
        kickUploadQueue()
        return START_STICKY
    }

    override fun onDestroy() {
        running.set(false)
        finishActiveSession(discard = false)
        try { Shizuku.removeBinderReceivedListener(binderReceived) } catch (_: Throwable) {}
        try { Shizuku.removeBinderDeadListener(binderDead) } catch (_: Throwable) {}
        try { Shizuku.unbindUserService(shizukuArgs, shizukuConn, true) } catch (_: Throwable) {}
        shizukuCapture = null
        netCallback?.let {
            try { (getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it) } catch (_: Throwable) {}
        }
        anywhereUploader.shutdown()
        releaseWakeLock()
        instance = null
        super.onDestroy()
    }

    private fun tryBindShizuku() {
        if (shizukuCapture != null) return
        val now = System.currentTimeMillis()
        if (shizukuBindAttemptAt > 0L && now - shizukuBindAttemptAt < 12_000L) return
        if (isShizukuSleeping(this)) return
        val alive = try { Shizuku.pingBinder() } catch (_: Throwable) { false }
        if (!alive) return
        val granted = try { Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED } catch (_: Throwable) { false }
        if (!granted) return
        shizukuBindAttemptAt = now
        try {
            Shizuku.bindUserService(shizukuArgs, shizukuConn)
        } catch (t: Throwable) {
            shizukuBindAttemptAt = 0L
            lastError = "Shizuku bind failed: ${t.message}"
        }
    }

    fun onShizukuPermissionGranted() {
        tryBindShizuku()
        notifyPageStatus()
    }

    private fun refreshStandbyState() {
        updateNotification()
        notifyPageStatus()
    }

    private fun watchNetwork() {
        val cm = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                ensureWirelessDebuggingOnWifi(this@MeetingRecorderService)
                tryBindShizuku()
                kickUploadQueue()
                if (shouldUseAnywhereBg() && (activeSession != null || countPendingSessions(this@MeetingRecorderService) > 0)) {
                    anywhereUploader.onNetworkChanged()
                }
            }
        }
        netCallback = cb
        try { cm.registerDefaultNetworkCallback(cb) } catch (_: Throwable) {}
    }

    // ---- Call detection loop (every 2s via Shizuku uid 2000) ----

    private fun watchLoop() {
        while (running.get()) {
            try {
                if (shizukuCapture == null) tryBindShizuku()
                val cap = shizukuCapture
                if (cap != null) {
                    val st = JSONObject(cap.getStatus())
                    val callKind = st.optString("callKind", "idle")
                    val sourceApp = st.optString("sourceApp", if (callKind == "cellular") "Phone call" else "Voice call")
                    val frogOn = FrogCallService.onCall

                    val sup = suppressedCallKind
                    if (sup != null) {
                        if (callKind != sup) {
                            if (suppressedIdleSince == 0L) suppressedIdleSince = System.currentTimeMillis()
                            else if (System.currentTimeMillis() - suppressedIdleSince >= CALL_END_GRACE_MS) {
                                android.util.Log.i("MeetingRecorder", "clearing manual-stop suppression for $sup (now $callKind)")
                                suppressedCallKind = null
                                suppressedIdleSince = 0L
                            }
                        } else {
                            suppressedIdleSince = 0L
                        }
                    }

                    val cur = activeSession
                    if (cur != null && cur.captureMode == "auto") {
                        if (callKind == "idle" || callKind != cur.captureKind || frogOn) {
                            if (callQuietSince == 0L) callQuietSince = System.currentTimeMillis()
                            else if (System.currentTimeMillis() - callQuietSince >= CALL_END_GRACE_MS) {
                                android.util.Log.i("MeetingRecorder", "call ended (${cur.sourceApp}, now $callKind); finalizing session ${cur.localId}")
                                finishActiveSession(discard = false)
                            }
                        } else {
                            callQuietSince = 0L
                        }
                    } else if (cur == null && isAutoRecordEnabled(this) && !frogOn && (callKind == "cellular" || callKind == "voip") && callKind != suppressedCallKind) {
                        android.util.Log.i("MeetingRecorder", "call detected: kind=$callKind app=$sourceApp")
                        startShizukuSession(callKind, sourceApp, captureMode = "auto")
                    }
                }
            } catch (t: Throwable) {
                if (t is android.os.DeadObjectException) {
                    shizukuCapture = null
                }
            }
            try { Thread.sleep(2000) } catch (_: InterruptedException) { break }
        }
    }

    // ---- Recording lifecycle ----

    @Synchronized
    private fun startShizukuSession(captureKind: String, sourceApp: String, captureMode: String) {
        if (activeSession != null) return
        val cap = shizukuCapture ?: return
        val localId = newLocalId()
        val dir = File(spoolRoot(this), localId).apply { mkdirs() }
        val startedAt = isoNow()
        val title = sourceApp.ifEmpty { if (captureKind == "cellular") "Phone call" else "Voice call" }

        val micPair = ParcelFileDescriptor.createPipe()
        val sysPair = ParcelFileDescriptor.createPipe()
        val sessionStartNanos = SystemClock.elapsedRealtimeNanos()
        val res = JSONObject(cap.startCapture(captureKind, micPair[1], sysPair[1]))
        // Close our copy of the write ends; Shizuku holds its dup'd descriptors
        try { micPair[1].close() } catch (_: Throwable) {}
        try { sysPair[1].close() } catch (_: Throwable) {}
        if (!res.optBoolean("ok", false)) {
            try { micPair[0].close() } catch (_: Throwable) {}
            try { sysPair[0].close() } catch (_: Throwable) {}
            lastError = res.optString("error", "Capture failed")
            notifyPageStatus()
            return
        }

        val s = RecordingSession(
            localId = localId,
            spoolDir = dir,
            title = title,
            sourceApp = sourceApp,
            captureMode = captureMode,
            captureKind = captureKind,
            startedAt = startedAt,
            sessionStartNanos = sessionStartNanos,
            micPipeRead = micPair[0],
            sysPipeRead = sysPair[0],
        )
        writeSessionMeta(s, finished = false, discarded = false)
        s.micSegmenter = TrackSegmenter("mic", sessionStartNanos) { pcm, t0, t1, isSpeech -> onChunk(s, "mic", pcm, t0, t1, isSpeech) }
        s.sysSegmenter = TrackSegmenter("system", sessionStartNanos) { pcm, t0, t1, isSpeech -> onChunk(s, "system", pcm, t0, t1, isSpeech) }

        activeSession = s
        mode = "recording"
        callQuietSince = 0L
        lastError = ""
        acquireWakeLock()
        enterForeground(recording = true, includeMicType = false)
        notifyPageStatus()

        s.micPipeThread = thread(name = "meeting-pipe-mic", isDaemon = true) {
            pumpPipe(micPair[0], s.micSegmenter!!, s)
        }
        s.sysPipeThread = thread(name = "meeting-pipe-sys", isDaemon = true) {
            pumpPipe(sysPair[0], s.sysSegmenter!!, s)
        }
        kickUploadQueue(force = true)
    }

    @SuppressLint("MissingPermission")
    @Synchronized
    private fun startManualSession(title: String) {
        if (activeSession != null) return
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            lastError = "Microphone permission required"
            notifyPageStatus()
            return
        }
        val localId = newLocalId()
        val dir = File(spoolRoot(this), localId).apply { mkdirs() }
        val startedAt = isoNow()
        val s = RecordingSession(
            localId = localId,
            spoolDir = dir,
            title = title,
            sourceApp = "Phone mic",
            captureMode = "manual",
            captureKind = "room",
            startedAt = startedAt,
        )
        writeSessionMeta(s, finished = false, discarded = false)
        s.micSegmenter = TrackSegmenter("mic", s.sessionStartNanos) { pcm, t0, t1, isSpeech -> onChunk(s, "mic", pcm, t0, t1, isSpeech) }

        val rec = try {
            Microphone.open(intArrayOf(MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.VOICE_RECOGNITION))
        } catch (t: Throwable) {
            lastError = "Mic open failed: ${t.message}"
            dir.deleteRecursively()
            notifyPageStatus()
            return
        }
        s.localMicRecord = rec
        activeSession = s
        mode = "recording"
        lastError = ""
        acquireWakeLock()
        enterForeground(recording = true, includeMicType = true)
        notifyPageStatus()

        thread(name = "meeting-room-mic", isDaemon = true) {
            val rate = rec.sampleRate
            val down = if (rate == RATE) null else SpeechBridge.Downsampler(rate)
            val buf = ByteArray(rate * 2 / 10)
            try {
                rec.startRecording()
                while (!s.stopped) {
                    val n = rec.read(buf, 0, buf.size)
                    if (n <= 0) {
                        if (n < 0) break
                        continue
                    }
                    val pcm = down?.process(buf, n) ?: buf.copyOf(n)
                    s.micSegmenter?.feed(pcm, pcm.size)
                }
            } catch (t: Throwable) {
                if (!s.stopped) lastError = "Mic read: ${t.message}"
            } finally {
                try { rec.stop() } catch (_: Throwable) {}
                try { rec.release() } catch (_: Throwable) {}
            }
        }
        kickUploadQueue(force = true)
    }

    private fun pumpPipe(pfd: ParcelFileDescriptor, seg: TrackSegmenter, s: RecordingSession) {
        val input: InputStream = ParcelFileDescriptor.AutoCloseInputStream(pfd)
        val buf = ByteArray(3200) // 100ms @ 16 kHz mono s16le
        try {
            while (!s.stopped) {
                val n = input.read(buf)
                if (n <= 0) break
                seg.feed(buf, n, SystemClock.elapsedRealtimeNanos())
            }
        } catch (_: Throwable) {
        } finally {
            try { input.close() } catch (_: Throwable) {}
        }
    }

    @Synchronized
    private fun finishActiveSession(discard: Boolean, manual: Boolean = false, remoteAlreadyStopped: Boolean = false) {
        val s = activeSession ?: return
        activeSession = null
        mode = "idle"
        s.discarded = discard || remoteAlreadyStopped
        if (manual && s.captureMode == "auto") {
            suppressedCallKind = s.captureKind
            suppressedIdleSince = 0L
            android.util.Log.i("MeetingRecorder", "manually stopped auto session (${s.captureKind}/${s.sourceApp}); suppressing restart until call ends")
        }
        // Stop capture first so the Shizuku writers close their pipe write ends and
        // pumpPipe can drain any remaining buffered frames cleanly to EOF before flush.
        try { shizukuCapture?.stopCapture() } catch (_: Throwable) {}
        try { s.localMicRecord?.stop() } catch (_: Throwable) {}
        if (!discard && !remoteAlreadyStopped) {
            try { s.micPipeThread?.join(600) } catch (_: InterruptedException) {}
            try { s.sysPipeThread?.join(600) } catch (_: InterruptedException) {}
        }
        s.stopped = true
        try { s.micPipeRead?.close() } catch (_: Throwable) {}
        try { s.sysPipeRead?.close() } catch (_: Throwable) {}
        if (remoteAlreadyStopped) {
            // The server already finalized or discarded this meeting; drop local spool without
            // sending a duplicate /finish or /discard request.
            s.spoolDir.deleteRecursively()
        } else if (!discard) {
            s.micSegmenter?.flush()
            s.sysSegmenter?.flush()
            writeSessionMeta(s, finished = true, discarded = false)
        } else {
            // Delete local PCM chunks; keep meta marked discarded so remote meeting gets discarded if already started
            s.spoolDir.listFiles()?.forEach { f ->
                if (f.name.endsWith(".pcm") || f.name.endsWith(".chunk.json")) f.delete()
            }
            val existingRemote = s.remoteId ?: readExistingRemoteId(s.spoolDir)
            if (existingRemote != null) {
                s.remoteId = existingRemote
                writeSessionMeta(s, finished = true, discarded = true)
            } else {
                s.spoolDir.deleteRecursively()
            }
        }
        releaseWakeLock()
        enterForeground(recording = false, includeMicType = false)
        notifyPageStatus()
        if (!remoteAlreadyStopped) kickUploadQueue(force = true)
    }

    private fun readExistingRemoteId(dir: File): String? {
        val mf = File(dir, "meta.json")
        if (!mf.exists()) return null
        return try {
            JSONObject(mf.readText()).optString("remoteId", "").takeIf { it.isNotEmpty() && it != "null" }
        } catch (_: Throwable) { null }
    }

    private fun writeSessionMeta(s: RecordingSession, finished: Boolean, discarded: Boolean) {
        synchronized(spoolMetaLock) {
            if (s.remoteId == null) {
                readExistingRemoteId(s.spoolDir)?.let { s.remoteId = it }
            }
            val j = JSONObject()
                .put("localId", s.localId)
                .put("remoteId", s.remoteId ?: JSONObject.NULL)
                .put("title", s.title)
                .put("sourceApp", s.sourceApp)
                .put("machine", (Build.MODEL ?: "Android").trim())
                .put("captureMode", s.captureMode)
                .put("captureKind", s.captureKind)
                .put("startedAt", s.startedAt)
                .put("finished", finished)
                .put("discarded", discarded)
                .put("endedAt", if (finished) isoNow() else JSONObject.NULL)
            val mf = File(s.spoolDir, "meta.json")
            val tmp = File(s.spoolDir, "meta.json.tmp")
            tmp.writeText(j.toString())
            if (!tmp.renameTo(mf)) mf.writeText(j.toString())
        }
    }

    private fun onChunk(s: RecordingSession, track: String, pcm: ByteArray, startSec: Double, endSec: Double, isSpeech: Boolean) {
        if (s.discarded || pcm.isEmpty()) return
        val seq = synchronized(s) { ++s.seq }
        val base = "%06d_%s".format(Locale.US, seq, track)
        val pcmName = "$base.pcm"
        val metaName = "$base.chunk.json"
        try {
            File(s.spoolDir, pcmName).writeBytes(pcm)
            val meta = JSONObject()
                .put("track", track)
                .put("startSec", startSec)
                .put("endSec", endSec)
                .put("isSpeech", isSpeech)
                .put("pcmName", pcmName)
            File(s.spoolDir, metaName).writeText(meta.toString())
            kickUploadQueue()
        } catch (_: Throwable) {}
    }

    // ---- Reliable background uploader (direct HTTP to lambda when reachable; WebView drains over Anywhere) ----

    fun kickUploadQueue(force: Boolean = false) {
        uploaderWake.offer(true)
        if (shouldUseAnywhereBg() && (activeSession != null || countPendingSessions(this) > 0 || countSpoolFiles(this) > 0)) {
            anywhereUploader.kick(force = force)
        }
        notifyPageStatus()
    }

    private fun shouldUseAnywhereBg(): Boolean {
        if (directAuth() != null) return false
        val m = prefs(this).getString("mode", null)
        return m == null || m == "anywhere"
    }

    private fun directAuth(): Pair<String, Map<String, String>>? {
        val p = prefs(this)
        val savedServer = (p.getString("server", "") ?: "").trim().trimEnd('/')
        val savedToken = (p.getString("token", "") ?: "").trim()
        val syncOrigin = (p.getString(PREF_SYNC_ORIGIN, "") ?: "").trim().trimEnd('/')
        val syncCookie = (p.getString(PREF_SYNC_COOKIE, "") ?: "").trim()
        val base = when {
            savedServer.startsWith("http://") || savedServer.startsWith("https://") -> savedServer
            (syncOrigin.startsWith("http://") || syncOrigin.startsWith("https://")) &&
                !syncOrigin.contains("encrypted-link-to-your-devices.rockfrog.ai") -> syncOrigin
            else -> return null
        }
        val headers = LinkedHashMap<String, String>()
        if (savedToken.isNotEmpty() && base == savedServer) {
            headers["Authorization"] = "Bearer $savedToken"
        }
        val cookie = try { CookieManager.getInstance().getCookie(base) } catch (_: Throwable) { null }
            ?.takeIf { it.isNotBlank() } ?: syncCookie
        if (cookie.isNotEmpty()) headers["Cookie"] = cookie
        headers["Origin"] = base
        return base to headers
    }

    private fun httpClientFor(base: String): OkHttpClient {
        cachedHttp?.let { if (cachedBase == base) return it }
        return ServerReach.httpClient(base).also { cachedHttp = it; cachedBase = base }
    }

    private fun postJson(base: String, headers: Map<String, String>, path: String, body: JSONObject): JSONObject {
        val client = httpClientFor(base)
        val rb = Request.Builder()
            .url(base + path)
            .post(RequestBody.create(MediaType.parse("application/json; charset=utf-8"), body.toString()))
        for ((k, v) in headers) rb.header(k, v)
        client.newCall(rb.build()).execute().use { resp ->
            val txt = resp.body()?.string() ?: "{}"
            if (!resp.isSuccessful) throw IllegalStateException("$path answered ${resp.code()}: ${txt.take(200)}")
            return JSONObject(txt)
        }
    }

    private fun canUploadDirectNow(): Boolean = directAuth() != null && !directFailing

    private fun uploadLoop() {
        while (running.get()) {
            try {
                if (directAuth() != null) {
                    val hadWork = drainSpoolDirect()
                    if (hadWork) directFailing = false
                    if (!hadWork) {
                        uploaderWake.poll(5, java.util.concurrent.TimeUnit.SECONDS)
                    }
                } else {
                    if (shouldUseAnywhereBg() && (activeSession != null || countPendingSessions(this) > 0 || countSpoolFiles(this) > 0)) {
                        anywhereUploader.kick()
                    }
                    uploaderWake.poll(10, java.util.concurrent.TimeUnit.SECONDS)
                }
            } catch (_: Throwable) {
                directFailing = true
                notifyPageStatus()
                try { Thread.sleep(4000) } catch (_: InterruptedException) { break }
            }
        }
    }

    private fun drainSpoolDirect(): Boolean {
        val auth = directAuth() ?: return false
        val (base, headers) = auth
        val root = spoolRoot(this)
        val dirs = root.listFiles()?.filter { it.isDirectory }?.sortedBy { it.name } ?: return false
        var didAny = false
        for (dir in dirs) {
            val mf = File(dir, "meta.json")
            if (!mf.exists()) { dir.deleteRecursively(); continue }
            val meta = try { JSONObject(mf.readText()) } catch (_: Throwable) { continue }
            val localId = meta.optString("localId", dir.name)
            var remoteId = meta.optString("remoteId", "").takeIf { it.isNotEmpty() && it != "null" }
            val finished = meta.optBoolean("finished", false)
            val discarded = meta.optBoolean("discarded", false)

            if (discarded) {
                if (remoteId != null) {
                    postJson(base, headers, "/api/meetings/discard", JSONObject().put("id", remoteId))
                }
                dir.deleteRecursively()
                didAny = true
                continue
            }

            val chunkFiles = dir.listFiles()?.filter { it.name.endsWith(".chunk.json") }?.sortedBy { it.name } ?: emptyList()
            if (remoteId == null && finished && chunkFiles.isEmpty()) {
                dir.deleteRecursively()
                didAny = true
                continue
            }

            if (remoteId == null) {
                val startBody = JSONObject()
                    .put("title", meta.optString("title", "Meeting"))
                    .put("sourceApp", meta.optString("sourceApp", "Phone"))
                    .put("machine", meta.optString("machine", Build.MODEL ?: "Android"))
                    .put("captureMode", meta.optString("captureMode", "auto"))
                meta.optString("startedAt", "").takeIf { it.isNotEmpty() }?.let { startBody.put("startedAt", it) }
                val created = postJson(base, headers, "/api/meetings/start", startBody)
                remoteId = created.optJSONObject("meeting")?.optString("id") ?: continue
                synchronized(spoolMetaLock) {
                    val fresh = try { JSONObject(mf.readText()) } catch (_: Throwable) { meta }
                    fresh.put("remoteId", remoteId)
                    val tmp = File(dir, "meta.json.tmp")
                    tmp.writeText(fresh.toString())
                    if (!tmp.renameTo(mf)) mf.writeText(fresh.toString())
                    activeSession?.takeIf { it.localId == localId }?.remoteId = remoteId
                }
                updateNotification()
                notifyPageStatus()
                didAny = true
            }

            var remoteStopped = false
            for (cf in chunkFiles) {
                val cj = try { JSONObject(cf.readText()) } catch (_: Throwable) { cf.delete(); continue }
                val pcmFile = File(dir, cj.optString("pcmName", ""))
                if (!pcmFile.exists()) { cf.delete(); continue }
                val b64 = Base64.encodeToString(pcmFile.readBytes(), Base64.NO_WRAP)
                val resp = postJson(base, headers, "/api/meetings/chunk", JSONObject()
                    .put("id", remoteId)
                    .put("track", cj.optString("track", "mic"))
                    .put("startSec", cj.optDouble("startSec", 0.0))
                    .put("endSec", cj.optDouble("endSec", 0.0))
                    .put("isSpeech", cj.optBoolean("isSpeech", true))
                    .put("pcmBase64", b64))
                if (resp.optBoolean("remoteStopped", false)) {
                    handleRemoteStop(this, localId, remoteId)
                    remoteStopped = true
                    didAny = true
                    break
                }
                pcmFile.delete()
                cf.delete()
                didAny = true
            }
            if (remoteStopped) continue

            if (finished && (activeSession == null || activeSession?.localId != localId)) {
                postJson(base, headers, "/api/meetings/finish", JSONObject()
                    .put("id", remoteId)
                    .put("endedAt", meta.optString("endedAt", isoNow())))
                dir.deleteRecursively()
                notifyPageStatus()
                didAny = true
            }
        }
        return didAny
    }

    private fun pendingSpoolCount(): Int = countSpoolFiles(this)

    private fun notifyPageStatus() {
        val act = MainActivity.current ?: return
        val status = statusJson(this)
        act.pageCall("w.chatteringPhoneMeetingStatus&&w.chatteringPhoneMeetingStatus($status)")
    }

    // ---- Notifications & WakeLock ----

    private fun createChannels() {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(
            NotificationChannel(CH_STANDBY, "Meeting call watcher", NotificationManager.IMPORTANCE_MIN)
                .apply { description = "Watches for phone and VoIP calls via Shizuku so meetings auto-record." }
        )
        nm.createNotificationChannel(
            NotificationChannel(CH_RECORDING, "Active meeting recording", NotificationManager.IMPORTANCE_LOW)
                .apply { description = "Shown while Chattering is recording a call or in-person meeting." }
        )
    }

    private fun buildNotification(recording: Boolean): Notification {
        val s = activeSession
        val hash = s?.remoteId?.let { "/#meetings=$it" } ?: "/#meetings"
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(NotifyService.EXTRA_URL, hash)
        }
        val piOpen = PendingIntent.getActivity(this, 420, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

        if (!recording || s == null) {
            val bgSt = anywhereUploader.state
            val pending = countSpoolFiles(this)
            val standbyText = when {
                pending > 0 && (bgSt == "uploading" || bgSt == "connecting" || bgSt.startsWith("connect:") || bgSt == "starting") ->
                    "Uploading recorded call to your computer ($pending pending)…"
                shizukuCapture != null -> "Auto-recording calls & Messenger via Shizuku"
                isShizukuSleeping(this) -> "Shizuku is in Deep Sleep — open Shizuku once to wake it"
                else -> "Waiting for Shizuku (tap to open Meetings)"
            }
            return NotificationCompat.Builder(this, CH_STANDBY)
                .setSmallIcon(R.drawable.ic_stat_rockfrog)
                .setContentTitle("Chattering call recorder ready")
                .setContentText(standbyText)
                .setContentIntent(piOpen)
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .build()
        }

        val piStop = PendingIntent.getService(
            this, 421, Intent(this, MeetingRecorderService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val piDiscard = PendingIntent.getService(
            this, 422, Intent(this, MeetingRecorderService::class.java).setAction(ACTION_DISCARD),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val kindLabel = when (s.captureKind) {
            "cellular" -> "dual-track phone call"
            "voip" -> "dual-track call audio"
            else -> "in-person mic"
        }
        return NotificationCompat.Builder(this, CH_RECORDING)
            .setSmallIcon(R.drawable.ic_stat_rockfrog)
            .setContentTitle("Recording · ${s.sourceApp}")
            .setContentText("Capturing $kindLabel. Tap to take notes.")
            .setContentIntent(piOpen)
            .setOngoing(true)
            .addAction(0, "Stop & enhance", piStop)
            .addAction(0, "Discard", piDiscard)
            .build()
    }

    private fun enterForeground(recording: Boolean, includeMicType: Boolean) {
        val n = buildNotification(recording)
        if (Build.VERSION.SDK_INT >= 34) {
            val type = if (includeMicType && checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            }
            try { startForeground(NOTIF_ID, n, type) }
            catch (_: Throwable) { startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) }
        } else {
            startForeground(NOTIF_ID, n)
        }
    }

    private fun updateNotification() {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIF_ID, buildNotification(mode == "recording"))
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "chattering:meeting-record").apply {
            setReferenceCounted(false)
            acquire(4 * 60 * 60 * 1000L) // up to 4 hours safety cap
        }
    }

    private fun releaseWakeLock() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Throwable) {}
        wakeLock = null
    }

    private fun newLocalId(): String {
        val bytes = ByteArray(3).also { SecureRandom().nextBytes(it) }
        val hex = bytes.joinToString("") { "%02x".format(it) }
        return "and_${System.currentTimeMillis().toString(36)}_$hex"
    }

    private fun isoNow(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("UTC")
        return fmt.format(Date())
    }

    // ---- Adaptive VAD segmenter (zero-duplicate lead-in + wall-clock stall guard) ----

    private class TrackSegmenter(
        private val track: String,
        private val sessionStartNanos: Long = 0L,
        private val onChunk: (pcm: ByteArray, startSec: Double, endSec: Double, isSpeech: Boolean) -> Unit,
    ) {
        private val frameBytes = 3200 // 100ms @ 16 kHz mono s16le
        private val preRollFrames = 3 // 300ms lead-in moved (never copied!) into speech onset
        private var leftover = ByteArray(0)
        private var totalTimelineFrames = 0L
        private var noiseFloor = 160.0
        private var inSpeech = false
        private var quietFrames = 0
        private var speechStartFrame = 0L
        private var quietStartFrame = 0L
        private val speechBuf = ByteArrayOutputStream()
        private val quietFramesList = ArrayList<ByteArray>()
        private var firstFeedDone = false
        private var baselineSkewSec = 0.0
        private var stallHits = 0
        private var minStallSec = Double.POSITIVE_INFINITY

        @Synchronized
        fun feed(input: ByteArray, len: Int, nowNanos: Long = 0L) {
            if (len <= 0) return
            if (sessionStartNanos > 0L && nowNanos > sessionStartNanos) {
                val elapsedSec = (nowNanos - sessionStartNanos) / 1e9
                if (!firstFeedDone) {
                    firstFeedDone = true
                    // If this track started delivering significantly later than session start
                    // (e.g. VoIP REMOTE_SUBMIX waiting for remote audio), anchor its timeline;
                    // otherwise record minor startup latency as baseline skew so drift stays 0.
                    val initDelay = elapsedSec - (len.toDouble() / BYTES_PER_SEC)
                    if (initDelay >= 0.40 && initDelay <= 300.0) {
                        totalTimelineFrames += Math.round(initDelay * 10.0)
                    } else if (initDelay > 0.0) {
                        baselineSkewSec = initDelay
                    }
                } else {
                    val trackEndSec = totalTimelineFrames * 0.1 + (leftover.size + len).toDouble() / BYTES_PER_SEC
                    val lagSec = (elapsedSec - baselineSkewSec) - trackEndSec
                    // Require 3 consecutive lagged reads so scheduler bursts never create false
                    // jumps, while real VoIP REMOTE_SUBMIX pauses or fallback reopens re-lock cleanly.
                    if (lagSec >= 0.60) {
                        stallHits++
                        if (lagSec < minStallSec) minStallSec = lagSec
                        if (stallHits >= 3) {
                            val jumpFrames = Math.round(minStallSec * 10.0).coerceIn(5L, 3000L)
                            flushLocked()
                            leftover = ByteArray(0)
                            totalTimelineFrames += jumpFrames
                            stallHits = 0
                            minStallSec = Double.POSITIVE_INFINITY
                        }
                    } else {
                        stallHits = 0
                        minStallSec = Double.POSITIVE_INFINITY
                    }
                }
            }
            val combined = if (leftover.isEmpty()) input.copyOf(len) else leftover + input.copyOf(len)
            var off = 0
            while (off + frameBytes <= combined.size) {
                val frame = combined.copyOfRange(off, off + frameBytes)
                off += frameBytes
                processFrame(frame)
            }
            leftover = if (off < combined.size) combined.copyOfRange(off, combined.size) else ByteArray(0)
        }

        private fun processFrame(frame: ByteArray) {
            val idx = totalTimelineFrames++
            val rms = frameRms(frame)
            val th = maxOf(220.0, noiseFloor * 2.4)
            val loud = rms >= th

            if (!inSpeech) {
                if (!loud) noiseFloor = noiseFloor * 0.96 + rms * 0.04
                if (loud) {
                    // Move (never duplicate!) the last `preRollFrames` quiet frames out of
                    // quietFramesList into speechBuf before flushing earlier quiet frames.
                    val leadCount = minOf(preRollFrames, quietFramesList.size)
                    val lead = if (leadCount > 0) {
                        val from = quietFramesList.size - leadCount
                        val slice = ArrayList<ByteArray>(leadCount)
                        for (i in from until quietFramesList.size) slice.add(quietFramesList[i])
                        quietFramesList.subList(from, quietFramesList.size).clear()
                        slice
                    } else emptyList()
                    if (quietFramesList.isNotEmpty()) emitQuiet(quietFramesList.size)
                    inSpeech = true
                    quietFrames = 0
                    speechStartFrame = maxOf(0L, idx - lead.size)
                    for (pf in lead) speechBuf.write(pf)
                    speechBuf.write(frame)
                } else {
                    if (quietFramesList.isEmpty()) quietStartFrame = idx
                    quietFramesList.add(frame)
                    // Keep the trailing `preRollFrames` buffered during periodic 20 s quiet
                    // flushes so an imminent speech onset still has 300 ms lead-in with zero duplication.
                    if (quietFramesList.size >= 200 + preRollFrames) {
                        emitQuiet(quietFramesList.size - preRollFrames)
                    }
                }
            } else {
                speechBuf.write(frame)
                if (loud) {
                    quietFrames = 0
                } else {
                    quietFrames++
                    if (quietFrames >= 7) { // 700ms pause ends utterance
                        emitSpeech()
                        inSpeech = false
                        quietFrames = 0
                    }
                }
                if (speechBuf.size() >= BYTES_PER_SEC * 18) {
                    emitSpeech()
                    speechStartFrame = totalTimelineFrames
                    quietFrames = 0
                }
            }
        }

        private fun emitSpeech() {
            if (speechBuf.size() == 0) return
            val pcm = speechBuf.toByteArray()
            speechBuf.reset()
            val startSec = speechStartFrame * 0.1
            val endSec = startSec + pcm.size.toDouble() / BYTES_PER_SEC
            onChunk(pcm, startSec, endSec, true)
        }

        private fun emitQuiet(count: Int) {
            val n = minOf(count, quietFramesList.size)
            if (n <= 0) return
            val out = ByteArrayOutputStream(n * frameBytes)
            for (i in 0 until n) out.write(quietFramesList[i])
            quietFramesList.subList(0, n).clear()
            val pcm = out.toByteArray()
            val startSec = quietStartFrame * 0.1
            val endSec = startSec + pcm.size.toDouble() / BYTES_PER_SEC
            quietStartFrame += n
            onChunk(pcm, startSec, endSec, false)
        }

        private fun flushLocked() {
            if (inSpeech) {
                emitSpeech()
                inSpeech = false
                quietFrames = 0
            }
            if (quietFramesList.isNotEmpty()) emitQuiet(quietFramesList.size)
        }

        @Synchronized
        fun flush() {
            flushLocked()
        }

        private fun frameRms(buf: ByteArray): Double {
            var sumSq = 0.0
            val n = buf.size / 2
            if (n <= 0) return 0.0
            var i = 0
            while (i + 1 < buf.size) {
                val lo = buf[i].toInt() and 0xff
                val hi = buf[i + 1].toInt()
                val s = (hi shl 8) or lo
                sumSq += s.toDouble() * s.toDouble()
                i += 2
            }
            return sqrt(sumSq / n)
        }
    }
}
