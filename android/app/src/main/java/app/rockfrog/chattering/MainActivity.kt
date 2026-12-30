package app.rockfrog.chattering

import kotlin.math.max
import kotlin.math.roundToInt
import android.annotation.SuppressLint
import android.Manifest
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.graphics.RectF
import android.graphics.Bitmap
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.WebResourceResponse
import android.webkit.ValueCallback
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import org.json.JSONObject
import android.widget.FrameLayout
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import rikka.shizuku.Shizuku

class MainActivity : AppCompatActivity() {
    companion object {
        /** The one activity, for the call service to reach its page (null when none). */
        @Volatile var current: MainActivity? = null; private set
        private const val SPEECH_PERMISSION_REQUEST = 4107
        private const val LISTEN_PERMISSION_REQUEST = 4110
        private const val FILE_CHOOSER_REQUEST = 4108
        private const val NOTIFY_PERMISSION_REQUEST = 4109
        private const val MIC_PERMISSION_REQUEST = 4111
        private const val WEB_MIC_PERMISSION_REQUEST = 4112
        private const val MEETING_MIC_PERMISSION_REQUEST = 4113
    }

    // Notifications (design/100, push-ui.js). On Android 13+ the
    // notification permission is asked first; the service starts once the
    // user answers yes, and the page is told the final state either way.
    // The page gives the subscription to each computer that should notify
    // this phone; the service receives through the relay's mailbox.
    inner class NotifyBridge {
        @JavascriptInterface
        fun isEnabled(): Boolean = NotifyService.isEnabled(this@MainActivity)

        /** This phone's notification address and keys (Web Push's shape). */
        @JavascriptInterface
        fun subscription(): String = try { NotifyService.subscription(this@MainActivity).toString() } catch (_: Exception) { "" }

        /** How a computer lists this phone. */
        @JavascriptInterface
        fun label(): String = (Build.MODEL ?: "Android").trim().take(40) + " · app"

        @JavascriptInterface
        fun setEnabled(on: Boolean) {
            runOnUiThread {
                if (!on) { NotifyService.setEnabled(this@MainActivity, false); tellPageNotify(false); return@runOnUiThread }
                if (Build.VERSION.SDK_INT >= 33 &&
                    checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY_PERMISSION_REQUEST)
                    return@runOnUiThread
                }
                NotifyService.setEnabled(this@MainActivity, true)
                tellPageNotify(true)
            }
        }
    }

    private fun tellPageNotify(on: Boolean) {
        PageCall.run(web, "w.nativeNotifyChanged&&w.nativeNotifyChanged($on)")
    }

    // Talking with the frog as a call (FrogCallService, design/102). The page
    // turns Talk on and off; the call keeps its microphone and its voice
    // going with the screen off, and gives the headset's button its job.
    inner class CallBridge {
        /** Talk on: a call with the frog begins (or the one ringing is answered). */
        @JavascriptInterface
        fun start() {
            runOnUiThread {
                FrogCallService.start(this@MainActivity)
                askBatteryOnce()
            }
        }
        /** Talk off: the call ends. */
        @JavascriptInterface
        fun end() { runOnUiThread { FrogCallService.hangUp(this@MainActivity) } }
        @JavascriptInterface
        fun state(): String = FrogCallService.state
        /** The frog's voice: "speaking", "paused" or "quiet" (from 0.3.16). */
        @JavascriptInterface
        fun frogVoice(v: String) { FrogCallService.frogVoiceIs(this@MainActivity, v) }
        /** The page's frog code is loaded: a call that waited for it may go on. */
        @JavascriptInterface
        fun ready() { pageReady = true }
        /** Why the app was opened, once: "start" (place a call), "answered",
         *  "ringing" (the frog's call waits for an answer), or "". */
        @JavascriptInterface
        fun takeOpen(): String { val how = pendingOpen ?: ""; pendingOpen = null; return how }
    }

    // Dual-track phone call & meeting recorder (MeetingRecorderService, design/117).
    inner class MeetingBridge {
        @JavascriptInterface
        fun status(): String = MeetingRecorderService.statusJson(this@MainActivity)

        @JavascriptInterface
        fun setAutoRecord(on: Boolean) {
            runOnUiThread {
                MeetingRecorderService.setAutoRecordEnabled(this@MainActivity, on)
                if (on) askBatteryOnce()
                tellPageMeetingStatus()
            }
        }

        @JavascriptInterface
        fun startManual(title: String) {
            runOnUiThread {
                val clean = title.trim().ifEmpty { "In-person meeting" }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    pendingManualMeetingTitle = clean
                    requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MEETING_MIC_PERMISSION_REQUEST)
                    return@runOnUiThread
                }
                askBatteryOnce()
                MeetingRecorderService.startManual(this@MainActivity, clean)
            }
        }

        @JavascriptInterface
        fun stop() {
            runOnUiThread { MeetingRecorderService.stopRecording(this@MainActivity, discard = false) }
        }

        @JavascriptInterface
        fun discard() {
            runOnUiThread { MeetingRecorderService.stopRecording(this@MainActivity, discard = true) }
        }

        @JavascriptInterface
        fun requestShizukuPermission() {
            runOnUiThread {
                try {
                    if (!Shizuku.pingBinder()) {
                        openShizuku()
                        return@runOnUiThread
                    }
                    if (Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) {
                        MeetingRecorderService.startWatcher(this@MainActivity)
                        MeetingRecorderService.instance?.onShizukuPermissionGranted()
                        tellPageMeetingStatus()
                        return@runOnUiThread
                    }
                    // Samsung Deep Sleep (DISABLED_UNTIL_USED) hides Shizuku's
                    // ContentProvider so RequestPermissionActivity crashes after 5s.
                    // Wake Shizuku via its launcher / App Info instead.
                    if (MeetingRecorderService.isShizukuSleeping(this@MainActivity)) {
                        Toast.makeText(
                            this@MainActivity,
                            "Shizuku is in Deep Sleep — open Shizuku once (or remove from Deep sleeping apps), then return to Chattering.",
                            Toast.LENGTH_LONG
                        ).show()
                        openShizuku()
                        return@runOnUiThread
                    }
                    Shizuku.requestPermission(MeetingRecorderService.SHIZUKU_PERMISSION_CODE)
                } catch (_: Throwable) {
                    openShizuku()
                }
            }
        }

        @JavascriptInterface
        fun openShizuku() {
            runOnUiThread {
                MeetingRecorderService.ensureWirelessDebuggingOnWifi(this@MainActivity)
                try {
                    val launch = packageManager.getLaunchIntentForPackage("moe.shizuku.privileged.api")
                    if (launch != null) {
                        startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        return@runOnUiThread
                    }
                } catch (_: Throwable) {}
                // If Shizuku is in Samsung Deep Sleep (DISABLED_UNTIL_USED),
                // getLaunchIntentForPackage returns null — open its App Info page
                // or MainActivity directly so the user can wake it.
                if (MeetingRecorderService.isShizukuInstalled(this@MainActivity)) {
                    try {
                        val direct = Intent(Intent.ACTION_MAIN)
                            .addCategory(Intent.CATEGORY_LAUNCHER)
                            .setComponent(android.content.ComponentName("moe.shizuku.privileged.api", "moe.shizuku.manager.MainActivity"))
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        startActivity(direct)
                        return@runOnUiThread
                    } catch (_: Throwable) {}
                    try {
                        val settings = Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                            .setData(Uri.parse("package:moe.shizuku.privileged.api"))
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        startActivity(settings)
                        return@runOnUiThread
                    } catch (_: Throwable) {}
                }
                Toast.makeText(this@MainActivity, "Install or open Shizuku to enable dual-track call capture.", Toast.LENGTH_LONG).show()
            }
        }

        @JavascriptInterface
        fun syncServer(origin: String, cookie: String) {
            MeetingRecorderService.syncPageAuth(this@MainActivity, origin, cookie)
        }

        @JavascriptInterface
        fun pendingSpool(): String = MeetingRecorderService.listPendingSpoolJson(this@MainActivity)

        @JavascriptInterface
        fun readSpoolPcm(localId: String, pcmName: String): String =
            MeetingRecorderService.readSpoolPcmBase64(this@MainActivity, localId, pcmName)

        @JavascriptInterface
        fun ackSpoolChunk(localId: String, metaName: String, pcmName: String) {
            MeetingRecorderService.ackSpoolChunk(this@MainActivity, localId, metaName, pcmName)
        }

        @JavascriptInterface
        fun setSpoolRemoteId(localId: String, remoteId: String) {
            MeetingRecorderService.setSpoolRemoteId(this@MainActivity, localId, remoteId)
        }

        @JavascriptInterface
        fun ackSpoolDone(localId: String) {
            MeetingRecorderService.ackSpoolSessionDone(this@MainActivity, localId)
            tellPageMeetingStatus()
        }

        @JavascriptInterface
        fun onRemoteStop(localId: String, remoteId: String) {
            MeetingRecorderService.handleRemoteStop(this@MainActivity, localId, remoteId)
            tellPageMeetingStatus()
        }

        @JavascriptInterface
        fun kickUpload() {
            MeetingRecorderService.instance?.kickUploadQueue(force = true)
        }
    }

    // Opt-in Android notification listener bridge (SignalNotifListener, design/118).
    private inner class SignalsBridge {
        @JavascriptInterface
        fun status(): String = SignalNotifListener.statusJson(this@MainActivity)

        @JavascriptInterface
        fun openSettings() {
            runOnUiThread {
                try { SignalNotifListener.openPermissionSettings(this@MainActivity) } catch (_: Throwable) {}
            }
        }

        @JavascriptInterface
        fun setFilter(enabled: Boolean, mode: String, packagesJson: String) {
            val list = mutableListOf<String>()
            try {
                val arr = org.json.JSONArray(packagesJson)
                for (i in 0 until arr.length()) {
                    val v = arr.optString(i, "").trim()
                    if (v.isNotEmpty()) list.add(v)
                }
            } catch (_: Throwable) {}
            SignalNotifListener.setFilter(this@MainActivity, enabled, mode, list)
        }

        @JavascriptInterface
        fun drainSpool(): String = SignalNotifListener.drainSpoolJson(this@MainActivity)

        @JavascriptInterface
        fun ackSpool(filesJson: String) {
            val list = mutableListOf<String>()
            try {
                val arr = org.json.JSONArray(filesJson)
                for (i in 0 until arr.length()) {
                    val v = arr.optString(i, "").trim()
                    if (v.isNotEmpty()) list.add(v)
                }
            } catch (_: Throwable) {}
            SignalNotifListener.ackSpoolFiles(this@MainActivity, list)
        }
    }

    @Volatile private var pendingManualMeetingTitle: String? = null
    private val shizukuPermListener = Shizuku.OnRequestPermissionResultListener { requestCode, grantResult ->
        if (requestCode == MeetingRecorderService.SHIZUKU_PERMISSION_CODE) {
            runOnUiThread {
                if (grantResult == PackageManager.PERMISSION_GRANTED) {
                    MeetingRecorderService.startWatcher(this)
                    MeetingRecorderService.instance?.onShizukuPermissionGranted()
                }
                tellPageMeetingStatus()
            }
        }
    }

    private fun tellPageMeetingStatus() {
        if (!::web.isInitialized) return
        val status = MeetingRecorderService.statusJson(this)
        PageCall.run(web, "w.chatteringPhoneMeetingStatus&&w.chatteringPhoneMeetingStatus($status)")
    }
    @Volatile var pageReady = false; private set
    @Volatile private var pendingOpen: String? = null
    @Volatile private var resumed = false
    /** A page that can carry a call: loaded, and its frog code has reported in. */
    val pageLoaded: Boolean get() = pageReady && ::web.isInitialized && web.visibility == View.VISIBLE

    fun pageCall(body: String) { if (::web.isInitialized) PageCall.run(web, body) }

    /** The call began or ended: the microphone that is open changes kind. */
    fun micCallChanged() {
        if (::mic.isInitialized) mic.callChanged()
        if (::listen.isInitialized) listen.callChanged()
    }

    /** The call ended while the app was behind: what onPause skipped for it. */
    fun callEnded() {
        runOnUiThread {
            if (resumed) return@runOnUiThread
            if (::listen.isInitialized) listen.onPause()
            if (::mic.isInitialized) mic.onPause()
            if (::web.isInitialized) web.onPause()
        }
    }

    /** Opened for a call (a notification, the tile, the headset's button,
     *  the ring page's Answer): the page opens the frog and turns Talk on. */
    private fun openedForCall(how: String) {
        pendingOpen = how
        if (::web.isInitialized) PageCall.run(web, "w.frogCallOpen&&w.frogCallOpen(${JSONObject.quote(how)})")
    }

    /** Samsung and others stop a sleeping app's network and timers after a
     *  while; a call must not drop. Asked once; Settings → Battery →
     *  Unrestricted does the same. */
    private fun askBatteryOnce() {
        val prefs = getSharedPreferences("chattering", Context.MODE_PRIVATE)
        if (prefs.getBoolean("asked_battery", false)) return
        prefs.edit().putBoolean("asked_battery", true).apply()
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
            if (pm.isIgnoringBatteryOptimizations(packageName)) return
            @SuppressLint("BatteryLife")
            val i = Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
            startActivity(i)
        } catch (_: Exception) {}
    }

    // The pending <input type=file> callback. The WebView contract: answer
    // exactly once, with null on cancel, or the page never opens a picker again.
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    // A page's own microphone request (getUserMedia) waiting for Android's answer.
    private var pendingWebMic: PermissionRequest? = null
    // True when the input accepts only images: the picked files are then
    // decoded here (see ImageIngest) instead of being handed to the page.
    private var fileChooserWantsImages = false
    private var fullscreenView: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null
    private var visibleBarsBeforeFullscreen = 0
    private var barsBehaviorBeforeFullscreen = 0

    private var lastPanelRefresh = -1000L

    // The AINOTE's quick-settings tile asks for one full frame. Do not
    // change the persistent display mode or reload the WebView.
    private fun refreshPanel() {
        if (!isEinkDevice || !hasWindowFocus() || ink.isDrawing()) return
        val now = SystemClock.uptimeMillis()
        if (now - lastPanelRefresh < 900L) return
        lastPanelRefresh = now
        pendingUndo?.let { web.removeCallbacks(it); pendingUndo = null }
        try {
            val manager = getSystemService(Class.forName("android.os.EbookManager"))
                ?: error("No e-paper service")
            manager.javaClass.getMethod("sendOneFullFrame").invoke(manager)
        } catch (e: Exception) {
            android.util.Log.w("ChatteringInk", "Panel refresh unavailable", e)
            Toast.makeText(this, "Use the tablet’s Refresh tile or double-tap with two fingers.", Toast.LENGTH_SHORT).show()
        }
    }

    inner class InkBridge {
        @JavascriptInterface
        fun refreshScreen() {
            runOnUiThread { refreshPanel() }
        }
        @JavascriptInterface
        fun setEnabled(on: Boolean) {
            runOnUiThread {
                ink.visibility = if (on) View.VISIBLE else View.GONE
                if (!on) ink.clearAll()
            }
        }
        @JavascriptInterface
        fun setErase(on: Boolean) {
            runOnUiThread { ink.erase = on }
        }
        @JavascriptInterface
        fun clearLive() {
            runOnUiThread { ink.clearLive() }
        }
        @JavascriptInterface
        fun clearAll() {
            runOnUiThread { ink.clearAll() }
        }
        /** Where the pen writes, in css pixels of the page (design/98). */
        @JavascriptInterface
        fun setRegion(left: Float, top: Float, right: Float, bottom: Float) {
            runOnUiThread { ink.region = if (right > left && bottom > top) RectF(left, top, right, bottom) else null }
        }
        /**
         * Covered parts of the writing area: "left,top,right,bottom;…" in css
         * pixels of the window. A pen landing there goes to the page.
         */
        @JavascriptInterface
        fun setHoles(list: String) {
            val rects = list.split(';').take(64).mapNotNull { part ->
                val v = part.split(',').mapNotNull { it.trim().toFloatOrNull() }
                if (v.size == 4 && v[2] > v[0] && v[3] > v[1]) RectF(v[0], v[1], v[2], v[3]) else null
            }
            runOnUiThread { ink.holes = rects }
        }
        /** The pen in hand (design/99): its name, its e-ink tone and its colour (ARGB). */
        @JavascriptInterface
        fun setPen(id: String, tone: Int, argb: Int) {
            val safe = if (Regex("^[a-z][a-z0-9-]{0,23}$").matches(id)) id else "ballpoint"
            // Up to 0xfff: the flags above the grey (grain 0x100, dash 0x200,
            // start 0x400, dots 0x800). Clamped to 0x1ff before 0.3.10, which
            // turned the lasso's dots into a solid line.
            runOnUiThread { ink.setPen(safe, tone.coerceIn(-1, 0xfff), argb) }
        }
        @JavascriptInterface
        fun setBrush(pressure: Float, tilt: Float) {
            if (pressure.isFinite() && tilt.isFinite()) runOnUiThread { ink.setBrush(pressure, tilt) }
        }
        @JavascriptInterface
        fun setForceProfile(light: Float, normal: Float, firm: Float, darkness: Float) {
            if (light.isFinite() && normal.isFinite() && firm.isFinite() && darkness.isFinite()) {
                runOnUiThread { ink.setForceProfile(light, normal, firm, darkness) }
            }
        }
        @JavascriptInterface
        fun setMaterial(flow: Float, flex: Float, angle: Float, load: Float, zoom: Float) {
            if (flow.isFinite() && flex.isFinite() && angle.isFinite() && load.isFinite() && zoom.isFinite()) {
                runOnUiThread { ink.setMaterial(flow, flex, angle, load, zoom) }
            }
        }
        /** Only while another screen is watching this note. A zero stops previews. */
        @JavascriptInterface
        fun setInkPreview(session: Int) {
            runOnUiThread {
                ink.previewSession = session
                if (session == 0) streamHover(false)
            }
        }
        /** Forward stylus hover & contact pointer updates to the page (from 0.3.21). */
        @JavascriptInterface
        fun setCursorActive(on: Boolean) {
            runOnUiThread {
                cursorActive = on
                ink.cursorActive = on
                if (!on) resetCursorPipe()
            }
        }
        /** The page's devicePixelRatio: its css pixel in device pixels. */
        @JavascriptInterface
        fun setPixelRatio(ratio: Float) {
            runOnUiThread { if (ratio > 0.25f && ratio < 8f) ink.cssPx = ratio }
        }
        @JavascriptInterface
        fun setWidth(cssPx: Float) {
            runOnUiThread { ink.setWidthCss(cssPx) }
        }
        /** This pen's typical pressure, learned by the page (counts as 0.5). */
        @JavascriptInterface
        fun setPressureTypical(p: Float) {
            runOnUiThread { if (p > 0.01f && p <= 1f) ink.typicalP = p }
        }
        /** The page has painted the last line: the app's copy may go once the pen rests. */
        @JavascriptInterface
        fun strokeDrawn() {
            runOnUiThread { ink.strokeDrawn() }
        }
        /** Is the e-ink panel's own overlay drawing the pen (diagnostics). */
        @JavascriptInterface
        fun fastNib(): Boolean = ink.fastNib()
    }
    private lateinit var web: WebView
    private lateinit var anywhere: AnywhereShell
    // "anywhere": paired computers through the encrypted link (design/85);
    // "server": one server by address (Tailscale, home network).
    private var mode = "anywhere"
    private lateinit var speech: SpeechBridge
    private lateinit var listen: ListenBridge
    private lateinit var mic: MicBridge
    // A link or a PDF shared from another app, for the page's reading list (design/111).
    private val share by lazy { ShareIngest(this) }
    private lateinit var ink: InkOverlay
    private var cursorActive = false
    // 1-in-flight coalesced IPC queue for live stylus cursor updates so hover
    // events can never pile up behind slow WebView JS frames on e-ink.
    private var cursorInFlight = false
    private var cursorPending = false
    private var cursorUrgent = false
    private var pendingCx10 = 0
    private var pendingCy10 = 0
    private var pendingCState = "off"
    private var pendingCErase = false
    private var lastSentCState = "off"
    private var cursorSentAt = 0L
    private var cursorGen = 0
    private var hoverInsideRegion = false
    private var unbufferedHover = false
    private val webAt = IntArray(2)
    private var webAtMs = 0L
    private val flushCursor = Runnable { flushPendingCursor() }
    private lateinit var setup: View
    private lateinit var error: TextView
    private lateinit var status: TextView

    /** Where the page is (being) loaded from; SpeechBridge reuses it. */
    @Volatile var serverBase: String = ""; private set
    @Volatile var serverToken: String = ""; private set
    @Volatile private var currentPageUrl: String = ""

    // Connection state machine. Each openServer() bumps the generation so a
    // slow probe from an earlier attempt cannot flip the screen afterwards.
    private enum class Conn { IDLE, CONNECTING, LOADED, FAILED }
    private var conn = Conn.IDLE
    private var connectGeneration = 0
    private var pendingKey: String? = null
    private var pageOk = false
    private var lastAutoRetryMs = 0L
    private val main = Handler(Looper.getMainLooper())
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private val isEinkDevice: Boolean
        get() = Build.MANUFACTURER.contains("iflytek", ignoreCase = true)
                || Build.MODEL.startsWith("XF-T5", ignoreCase = true)

    private val isPhone: Boolean
        get() = !isEinkDevice && resources.configuration.smallestScreenWidthDp < 600

    private fun deviceScript(): String = when {
        isEinkDevice -> "try{localStorage.setItem('chattering.theme','eink');document.documentElement.dataset.theme='eink';document.documentElement.dataset.form='eink'}catch(e){}"
        isPhone -> "try{let t=localStorage.getItem('chattering.theme');if(!t||t==='eink'){t='rockfrog';localStorage.setItem('chattering.theme',t)}if(t==='auto')delete document.documentElement.dataset.theme;else document.documentElement.dataset.theme=t;document.documentElement.dataset.form='phone'}catch(e){}"
        else -> "try{document.documentElement.dataset.form='tablet'}catch(e){}"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        setContentView(R.layout.activity_main)
        web = findViewById(R.id.web)
        ink = findViewById(R.id.ink)
        setup = findViewById(R.id.setup)
        error = findViewById(R.id.error)
        status = findViewById(R.id.status)
        val server = findViewById<EditText>(R.id.server)
        val token = findViewById<EditText>(R.id.token)
        val prefs = getSharedPreferences("chattering", Context.MODE_PRIVATE)
        server.setText(prefs.getString("server", ""))
        token.setText(prefs.getString("token", ""))
        findViewById<Button>(R.id.connect).setOnClickListener {
            val url = ServerReach.normalizeBase(server.text.toString())
            val pin = token.text.toString().trim()
            if (url.isEmpty()) {
                showError("Enter the server address.")
                return@setOnClickListener
            }
            prefs.edit().putString("server", url).putString("token", pin).putString("mode", "server").apply()
            mode = "server"
            openServer(url, pin)
        }
        findViewById<Button>(R.id.pairInstead).setOnClickListener { openAnywhere(null) }
        configureInk()
        anywhere = AnywhereShell(this)
        speech = SpeechBridge(this, web)
        listen = ListenBridge(this, web)
        mic = MicBridge(this, web)
        configureWebView()
        val saved = prefs.getString("server", "") ?: ""
        val link = intent?.data
        val directHub = extractDirectHubUrl(link)
        when {
            // A pairing code scanned with the camera, or a relay link tapped.
            anywhere.isRelay(link) || anywhere.isPairingLink(link) -> openAnywhere(link.toString())
            // A company Hub QR code or chattering://hub?url=... deep link (design/133).
            directHub != null -> openDirectHub(directHub)
            prefs.getString("mode", null) == "anywhere" -> openAnywhere(null, notificationPath(intent))
            saved.isNotEmpty() && (prefs.getString("mode", null) == "server" || prefs.contains("token")) -> {
                mode = "server"
                val openKey = intent?.getStringExtra(NotifyService.EXTRA_KEY)
                val openRawHash = if (openKey == null) intent?.getStringExtra(NotifyService.EXTRA_URL)?.takeIf { it.startsWith("/#") }?.removePrefix("/") else null
                openServer(saved, prefs.getString("token", "") ?: "", openKey, openRawHash)
            }
            else -> openAnywhere(null)
        }
        NotifyService.startIfEnabled(this)
        try { Shizuku.addRequestPermissionResultListener(shizukuPermListener) } catch (_: Throwable) {}
        MeetingRecorderService.startIfEnabled(this)
        if (intent?.action == FrogCallService.ACTION_OPEN) openedForCall(intent.getStringExtra(FrogCallService.EXTRA_HOW) ?: "start")
        // Started by Share: the page takes it when it has loaded (takeShared).
        share.take(intent)
    }

    // A tapped notification lands here (singleTask): jump the loaded page to
    // that conversation instead of reloading everything.
    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        val link = intent?.data
        if (anywhere.isRelay(link) || anywhere.isPairingLink(link)) { openAnywhere(link.toString()); return }
        val directHub = extractDirectHubUrl(link)
        if (directHub != null) { openDirectHub(directHub); return }
        if (intent?.action == FrogCallService.ACTION_OPEN) { openedForCall(intent.getStringExtra(FrogCallService.EXTRA_HOW) ?: "start"); return }
        // Shared from another app while open: the loaded page is told (an
        // older page, without the hook, finds it when it next loads).
        if (share.take(intent)) { if (::web.isInitialized) PageCall.run(web, "w.chatteringShared&&w.chatteringShared()"); return }
        val key = intent?.getStringExtra(NotifyService.EXTRA_KEY)
        val urlExtra = intent?.getStringExtra(NotifyService.EXTRA_URL)?.takeIf { it.startsWith("/") && !it.startsWith("//") }
        if (key == null && urlExtra == null) return
        if (web.visibility != View.VISIBLE) return
        // Through the encrypted link the shell opens it, at the computer the
        // notification came from (anywhere/public/shell.js, openAt).
        if (mode == "anywhere") {
            val url = urlExtra ?: ("/#" + Uri.encode(key!!))
            val home = intent?.getStringExtra(NotifyService.EXTRA_HOME) ?: ""
            web.evaluateJavascript("window.anywhereOpen&&window.anywhereOpen(${JSONObject.quote(home)},${JSONObject.quote(url)})", null)
            return
        }
        if (key == null && urlExtra != null && urlExtra.startsWith("/#")) {
            val rawHash = urlExtra.removePrefix("/")
            PageCall.run(web, "w.location.hash=${JSONObject.quote(rawHash)}")
            return
        }
        val encoded = Uri.encode(key!!)
        PageCall.run(web, "w.location.hash='#$encoded'")
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        // Focus goes before an app switch animates: the panel overlay must be
        // cleared and handed back now, or its ink shows over the next app.
        if (!hasFocus && ::ink.isInitialized) ink.clearAll()
        if (!hasFocus) {
            hoverInsideRegion = false
            val wasCursor = cursorActive
            resetCursorPipe()
            if (wasCursor && ::web.isInitialized) PageCall.run(web, "w.fileInkCursor&&w.fileInkCursor(0,0,'off',false)")
        }
        if (hasFocus && mode == "anywhere" && ::web.isInitialized) web.evaluateJavascript("window.anywhereAppFocus&&window.anywhereAppFocus()", null)
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        NotifyService.appOnScreen = true
        FrogCallService.onScreen(this)
        MeetingRecorderService.ensureWirelessDebuggingOnWifi(this)
        if (::web.isInitialized) {
            web.onResume()
            tellPageMeetingStatus()
        }
        if (::listen.isInitialized) listen.onResume()
        if (::mic.isInitialized) mic.onResume()
        // Coming back from background in Anywhere mode: WebView timers were
        // paused, so nudge the shell to verify the tunnel or abort a stale
        // connecting attempt immediately.
        if (mode == "anywhere" && ::web.isInitialized) {
            web.evaluateJavascript("window.anywhereWake&&window.anywhereWake('resume')", null)
        }
        // Coming back to a failed screen: the user may have fixed Wi-Fi or
        // Tailscale in the meantime, so try again without being asked.
        if (conn == Conn.FAILED) autoRetry()
    }

    override fun onPause() {
        resumed = false
        NotifyService.appOnScreen = false
        if (::ink.isInitialized) ink.clearAll()
        hoverInsideRegion = false
        val wasCursor = cursorActive
        resetCursorPipe()
        if (wasCursor && ::web.isInitialized) PageCall.run(web, "w.fileInkCursor&&w.fileInkCursor(0,0,'off',false)")
        // In a call with the frog the page goes on behind the screen: its
        // microphone and its voice are the call's (FrogCallService; the
        // bridges skip their pause too). callEnded() pauses it when the
        // call ends with the app still behind.
        if (FrogCallService.onCall) { super.onPause(); return }
        if (::listen.isInitialized) listen.onPause()
        if (::mic.isInitialized) mic.onPause()
        if (::web.isInitialized) {
            PageCall.run(web, "w.document.querySelectorAll('video').forEach(v=>v.pause())")
            web.onPause()
        }
        super.onPause()
    }

    // A network change (Wi-Fi joined, mobile data, Tailscale up) is the
    // moment a failed connection becomes possible again. In Anywhere mode,
    // also notify the shell so it can drop a stale connecting attempt or
    // re-check a tunnel bound to the previous interface.
    override fun onStart() {
        super.onStart()
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val registeredAt = SystemClock.uptimeMillis()
        var currentNet: Network? = null
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                main.post {
                    val initial = currentNet == null && (SystemClock.uptimeMillis() - registeredAt) < 1000
                    val changed = currentNet != network
                    currentNet = network
                    if (mode == "anywhere" && ::web.isInitialized && !initial && changed) {
                        web.evaluateJavascript("window.anywhereWake&&window.anywhereWake('network')", null)
                    } else if (conn == Conn.FAILED) {
                        autoRetry()
                    }
                }
            }
            override fun onLost(network: Network) {
                main.post { if (currentNet == network) currentNet = null }
            }
        }
        try { cm.registerDefaultNetworkCallback(cb); networkCallback = cb } catch (_: Exception) {}
    }

    override fun onStop() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        networkCallback?.let { try { cm?.unregisterNetworkCallback(it) } catch (_: Exception) {} }
        networkCallback = null
        super.onStop()
    }

    /** Retries the last connection at most once every few seconds. */
    private fun autoRetry(): Boolean {
        val now = SystemClock.uptimeMillis()
        if (now - lastAutoRetryMs < 3000 || serverBase.isEmpty()) return false
        lastAutoRetryMs = now
        openServer(serverBase, serverToken, pendingKey)
        return true
    }

    private fun showSetup() {
        hideFullscreenVideo()
        status.visibility = View.GONE
        setup.visibility = View.VISIBLE
        web.visibility = View.GONE
    }

    private fun showError(message: String) {
        error.visibility = View.VISIBLE
        error.text = message
    }

    private fun showStatus(message: String) {
        status.text = message
        status.visibility = View.VISIBLE
    }

    // The MotionEvent overload only unbatches *touch*. On a 45 Hz tablet,
    // waiting for the next display frame before forwarding hover costs up
    // to 22 ms. The class overload covers fingers too, so request it only
    // while pointing over the note for an audience, never for scrolling.
    private fun streamHover(on: Boolean) {
        if (Build.VERSION.SDK_INT < 30 || unbufferedHover == on) return
        unbufferedHover = on
        ink.requestUnbufferedDispatch(if (on) InputDevice.SOURCE_CLASS_POINTER else InputDevice.SOURCE_CLASS_NONE)
    }

    private fun resetCursorPipe() {
        streamHover(false)
        main.removeCallbacks(flushCursor)
        cursorGen++
        cursorInFlight = false
        cursorPending = false
        cursorUrgent = false
        lastSentCState = "off"
    }

    private fun cancelPendingHover() {
        if (cursorPending && pendingCState != "down") {
            main.removeCallbacks(flushCursor)
            cursorPending = false
            cursorUrgent = false
        }
    }

    private fun queueCursor(x10: Int, y10: Int, state: String, erasing: Boolean, immediate: Boolean = false) {
        if (!::web.isInitialized || web.visibility != View.VISIBLE) return
        val now = SystemClock.uptimeMillis()
        // Watchdog: recover if a WebView ValueCallback was dropped during a stall.
        if (cursorInFlight && now - cursorSentAt > 1500L) {
            cursorInFlight = false
            cursorGen++
        }
        val stateChanged = state != lastSentCState
        pendingCx10 = x10
        pendingCy10 = y10
        pendingCState = state
        pendingCErase = erasing
        cursorPending = true
        if (immediate || stateChanged || state == "off") cursorUrgent = true
        scheduleCursor()
    }

    private fun scheduleCursor() {
        if (cursorInFlight || !cursorPending) return
        val gap = if (ink.previewSession != 0) InkOverlay.MOTION_MS else 20L
        val wait = if (cursorUrgent) 0L else gap - (SystemClock.uptimeMillis() - cursorSentAt)
        main.removeCallbacks(flushCursor)
        if (wait <= 0L) flushPendingCursor() else main.postDelayed(flushCursor, wait)
    }

    private fun flushPendingCursor() {
        main.removeCallbacks(flushCursor)
        if (!cursorPending || cursorInFlight || !::web.isInitialized || web.visibility != View.VISIBLE) return
        val x10 = pendingCx10
        val y10 = pendingCy10
        val state = pendingCState
        val erasing = pendingCErase
        cursorPending = false
        cursorUrgent = false
        cursorInFlight = true
        lastSentCState = state
        cursorSentAt = SystemClock.uptimeMillis()
        val gen = cursorGen
        PageCall.run(web, "w.fileInkCursor&&w.fileInkCursor($x10,$y10,'$state',$erasing)") {
            if (gen != cursorGen) return@run
            cursorInFlight = false
            scheduleCursor()
        }
    }

    private fun configureInk() {
        ink.onStrokeStart = { cancelPendingHover() }
        ink.onPreview = { gen, session, start, samples, tilt, azimuth ->
            // Only decimal integers produced by InkOverlay, never page text.
            PageCall.run(web, "w.fileInkPreview&&w.fileInkPreview($session,$start,[$samples],$tilt,$azimuth)") {
                ink.onPreviewDone(gen)
            }
        }
        ink.onCursor = { x10, y10, state, erasing ->
            queueCursor(x10, y10, state, erasing, immediate = state == "off")
        }
        ink.listener = InkOverlay.Listener { packed, erase, pen ->
            val safe = packed.replace("'", "")
            val safePen = if (Regex("^[a-z][a-z0-9-]{0,23}$").matches(pen)) pen else "ballpoint"
            PageCall.run(web, "w.fileInkAcceptPacked&&w.fileInkAcceptPacked('$safe',$erase,'$safePen')")
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            // Allow OIDC IdP redirects (Google, Microsoft Entra ID, Okta, Keycloak)
            // inside the same WebView cookie jar without triggering WebView UA blocks (design/133).
            javaScriptCanOpenWindowsAutomatically = true
            val defaultUa = userAgentString ?: ""
            if (defaultUa.isNotEmpty()) {
                userAgentString = defaultUa
                    .replace("; wv)", ")")
                    .replace(Regex("\\sVersion/\\d+\\.\\d+"), "")
            }
            // Phones must honor the viewport meta tag. Desktop overview mode
            // shrinks the complete Gantt into an unreadable 980 px canvas.
            loadWithOverviewMode = !isPhone
            useWideViewPort = !isPhone
            textZoom = 100
            builtInZoomControls = false
            displayZoomControls = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            // The computer sends this page sounds to play: a finished reply's
            // chime, the frog's voice while you talk with it (design/100, 102).
            // A WebView refuses media no tap started by default, and the frog's
            // turns are hands-free ("over"), so they would never be heard.
            mediaPlaybackRequiresUserGesture = false
        }
        web.addJavascriptInterface(InkBridge(), "ChatteringInk")
        web.addJavascriptInterface(speech, "ChatteringSpeech")
        web.addJavascriptInterface(listen, "ChatteringListen")
        web.addJavascriptInterface(mic, "ChatteringMic")
        web.addJavascriptInterface(NotifyBridge(), "ChatteringNotify")
        web.addJavascriptInterface(CallBridge(), "ChatteringCall")
        web.addJavascriptInterface(MeetingBridge(), "ChatteringMeetings")
        web.addJavascriptInterface(SignalsBridge(), "ChatteringSignals")
        web.addJavascriptInterface(AppBridge(), "ChatteringApp")
        web.setDownloadListener { url, userAgent, disposition, mime, _ ->
            downloadMedia(url, userAgent, disposition, mime)
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (view == null || fullscreenView != null) { callback?.onCustomViewHidden(); return }
                val controller = WindowCompat.getInsetsController(window, window.decorView)
                val insets = ViewCompat.getRootWindowInsets(window.decorView)
                visibleBarsBeforeFullscreen = 0
                for (bar in intArrayOf(WindowInsetsCompat.Type.statusBars(), WindowInsetsCompat.Type.navigationBars())) {
                    if (insets?.isVisible(bar) != false) visibleBarsBeforeFullscreen = visibleBarsBeforeFullscreen or bar
                }
                barsBehaviorBeforeFullscreen = controller.systemBarsBehavior
                fullscreenView = view; fullscreenCallback = callback
                view.setBackgroundColor(android.graphics.Color.BLACK)
                findViewById<FrameLayout>(android.R.id.content).addView(view,
                    FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
                web.visibility = View.INVISIBLE
                controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                controller.hide(WindowInsetsCompat.Type.systemBars())
            }

            override fun onHideCustomView() { hideFullscreenVideo() }

            // A page asking for the microphone itself (getUserMedia). The
            // WebView denies every such request unless the app answers it,
            // whatever Android's settings say: dictation and voice commands
            // that record in the page said "Permission denied" with the
            // microphone allowed. Only the microphone, and only for the page
            // Chattering shows (the address it loaded: the server, or the
            // relay's page and the app inside it), never for the other
            // origins it frames (what agents make, at their own address).
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    val wantsMic = request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                    val others = request.resources.any { it != PermissionRequest.RESOURCE_AUDIO_CAPTURE }
                    if (!wantsMic || others || !sameOrigin(request.origin, web.url)) { request.deny(); return@runOnUiThread }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                    } else {
                        pendingWebMic?.deny()
                        pendingWebMic = request
                        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), WEB_MIC_PERMISSION_REQUEST)
                    }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (pendingWebMic === request) pendingWebMic = null
            }


            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?,
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = callback
                val accepts = params?.acceptTypes?.filter { it.isNotBlank() } ?: emptyList()
                fileChooserWantsImages = accepts.isNotEmpty() && accepts.all { it.trim().startsWith("image/") }
                val intent = try {
                    params?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                } catch (_: Exception) {
                    Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                    }
                }
                if (params?.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    startActivityForResult(Intent.createChooser(intent, "Choose"), FILE_CHOOSER_REQUEST)
                    true
                } catch (_: Exception) {
                    fileChooserCallback = null
                    callback?.onReceiveValue(null)
                    false
                }
            }
        }
        // The relay's pages come from this app, never the network (AnywhereShell):
        // for the page itself, and for the service worker's own fetches.
        ServiceWorkerController.getInstance().setServiceWorkerClient(object : ServiceWorkerClient() {
            override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? = anywhere.intercept(request)
        })
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? =
                anywhere.intercept(request)

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                currentPageUrl = url ?: ""
                pageReady = false
                cursorActive = false
                hoverInsideRegion = false
                if (::ink.isInitialized) ink.cursorActive = false
                resetCursorPipe()
                applyReading(false)
                // Only inject Chattering theme/form script on Chattering's own origin,
                // never onto third-party OIDC identity provider pages (design/133).
                if (isChatteringOrigin(url)) view?.evaluateJavascript(deviceScript(), null)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                currentPageUrl = url ?: currentPageUrl
                if (isChatteringOrigin(url)) {
                    view?.evaluateJavascript(deviceScript(), null)
                    // Persist newly minted OIDC/session cookies immediately across restarts.
                    try { CookieManager.getInstance().flush() } catch (_: Throwable) {}
                }
            }

            // Self-signed certificates are the norm for a personal server on
            // the home LAN or the tailnet; anywhere else they stay an error.
            override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
                val host = ServerReach.host(error?.url ?: "")
                if (ServerReach.isPrivateHost(host)) handler?.proceed() else handler?.cancel()
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                pageOk = true
                if (conn == Conn.CONNECTING) { conn = Conn.LOADED; status.visibility = View.GONE }
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                if (request?.isForMainFrame != true) return
                // The encrypted link's page comes from the app itself; its own
                // screens say when the computer cannot be reached.
                if (mode == "anywhere") return
                // The page itself failed (server went away, network switched
                // mid-load). Go through the same connect path: it starts
                // Tailscale when that is what is missing, and otherwise
                // explains the failure instead of leaving a white page.
                conn = Conn.FAILED
                pageOk = false
                if (!autoRetry()) fail(reachFailureText(ServerReach.host(serverBase), error?.description?.toString()))
            }

            // The page routes links to other sites through ChatteringApp
            // .openExternal (it knows a link from the machine switcher; this
            // side does not). Here only non-web schemes (mailto:, tel:,
            // intent:) are handed out: the WebView cannot show them and
            // would replace Chattering with an error page.
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url ?: return false
                val scheme = url.scheme?.lowercase() ?: return false
                if (scheme == "http" || scheme == "https" || scheme == "file" || scheme == "about" || scheme == "javascript") return false
                return openOutside(url)
            }
        }
    }

    private fun hideFullscreenVideo() {
        val view = fullscreenView ?: return
        fullscreenView = null
        (view.parent as? android.view.ViewGroup)?.removeView(view)
        web.visibility = View.VISIBLE
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior = barsBehaviorBeforeFullscreen
        controller.show(visibleBarsBeforeFullscreen)
        val callback = fullscreenCallback; fullscreenCallback = null
        callback?.onCustomViewHidden()
    }

    private fun downloadMedia(url: String, userAgent: String?, disposition: String?, mime: String?) {
        try {
            val uri = Uri.parse(url)
            val server = Uri.parse(serverBase)
            // Never forward session cookies to a different origin or an arbitrary
            // redirecting endpoint. The media endpoint streams the authorized file.
            val port: (Uri) -> Int = { if (it.port != -1) it.port else if (it.scheme == "https") 443 else 80 }
            require(uri.scheme in listOf("https", "http") && uri.scheme == server.scheme &&
                uri.host == server.host && port(uri) == port(server) && uri.path == "/api/file/media")
            // WebView may call DownloadListener before exposing the response's
            // Content-Disposition (notably for <a download>). Our authorized
            // endpoint already carries the original filename in its path query.
            val originalName = uri.getQueryParameter("path")?.substringAfterLast('/')
                ?.takeIf { it.isNotBlank() && it != "." && it != ".." }
            val name = (originalName ?: URLUtil.guessFileName(url, disposition, mime))
                .replace(Regex("[\\\\/\\p{Cntrl}]"), "_")
            val request = DownloadManager.Request(uri)
                .setTitle(name).setMimeType(mime ?: "application/octet-stream")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("Cookie", it) }
            userAgent?.let { request.addRequestHeader("User-Agent", it) }
            if (Build.VERSION.SDK_INT >= 29) request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            else request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name)
            (getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
            Toast.makeText(this, "Downloading $name — see Downloads", Toast.LENGTH_LONG).show()
        } catch (_: Exception) {
            val why = if (mode == "anywhere") "Downloads do not go through the encrypted link yet." else "Could not start this download. Try opening Chattering in your browser."
            Toast.makeText(this, why, Toast.LENGTH_LONG).show()
        }
    }

    fun requestListenPermission() {
        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), LISTEN_PERMISSION_REQUEST)
    }

    fun requestMicPermission() {
        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_PERMISSION_REQUEST)
    }

    fun requestSpeechPermission() {
        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), SPEECH_PERMISSION_REQUEST)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != FILE_CHOOSER_REQUEST) return
        val cb = fileChooserCallback ?: return
        fileChooserCallback = null
        val wantsImages = fileChooserWantsImages
        fileChooserWantsImages = false
        val uris = mutableListOf<Uri>()
        if (resultCode == RESULT_OK && data != null) {
            data.clipData?.let { clip -> for (i in 0 until clip.itemCount) uris.add(clip.getItemAt(i).uri) }
            if (uris.isEmpty()) data.data?.let { uris.add(it) }
        }
        if (!wantsImages || uris.isEmpty()) {
            cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
            return
        }
        // Pictures never reach the page as files. The WebView would decode a
        // 30 MB camera shot in full (and cannot read HEIC at all); the app
        // decodes each one at a sampled size and attaches a small JPEG
        // through the same hook that pasted images use. The input itself
        // sees a cancel, which is the answer the WebView contract allows.
        cb.onReceiveValue(null)
        ingestPickedImages(uris)
    }

    private fun ingestPickedImages(uris: List<Uri>) {
        Thread({
            var failed = 0
            for (uri in uris) {
                val jpeg = try { ImageIngest.toJpeg(this, uri) } catch (_: Throwable) { null }
                if (jpeg == null) { failed++; continue }
                val name = (ImageIngest.displayName(this, uri) ?: "photo").substringBeforeLast('.') + ".jpg"
                ImageIngest.inject(web, jpeg, name)
            }
            if (failed > 0) runOnUiThread {
                val what = if (uris.size == 1) "that picture" else "$failed of ${uris.size} pictures"
                Toast.makeText(this, "Could not read $what.", Toast.LENGTH_LONG).show()
            }
        }, "chattering-pick").start()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == LISTEN_PERMISSION_REQUEST) {
            listen.onPermissionResult(grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED)
        } else if (requestCode == SPEECH_PERMISSION_REQUEST) {
            speech.onPermissionResult(
                grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED)
        } else if (requestCode == MIC_PERMISSION_REQUEST) {
            mic.onPermissionResult(grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED)
        } else if (requestCode == WEB_MIC_PERMISSION_REQUEST) {
            val request = pendingWebMic ?: return
            pendingWebMic = null
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
            else request.deny()
        } else if (requestCode == NOTIFY_PERMISSION_REQUEST) {
            val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
            NotifyService.setEnabled(this, granted)
            tellPageNotify(granted)
        } else if (requestCode == MEETING_MIC_PERMISSION_REQUEST) {
            val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
            val title = pendingManualMeetingTitle ?: "In-person meeting"
            pendingManualMeetingTitle = null
            if (granted) {
                askBatteryOnce()
                MeetingRecorderService.startManual(this, title)
            } else {
                Toast.makeText(this, "Microphone permission is required to record in-person meetings.", Toast.LENGTH_LONG).show()
            }
            tellPageMeetingStatus()
        }
    }

    // Same scheme, host and port: the page asking is the page Chattering shows.
    private fun sameOrigin(origin: Uri?, url: String?): Boolean {
        if (origin == null || url.isNullOrEmpty()) return false
        val top = Uri.parse(url)
        fun port(u: Uri) = if (u.port != -1) u.port else if (u.scheme == "https") 443 else if (u.scheme == "http") 80 else -1
        return origin.scheme.equals(top.scheme, true) && origin.host.equals(top.host, true) && port(origin) == port(top)
    }

    /** True when [url] belongs to our Chattering Hub or Anywhere relay (not an external OIDC IdP). */
    private fun isChatteringOrigin(url: String?): Boolean {
        if (url.isNullOrEmpty()) return false
        val uri = try { Uri.parse(url) } catch (_: Exception) { return false }
        if (mode == "anywhere") return anywhere.isRelay(uri)
        return serverBase.isNotEmpty() && sameOrigin(uri, serverBase)
    }

    /** Extracts a validated direct Hub origin from a `chattering://hub?url=...` deep link or scanned HTTPS Hub QR. */
    private fun extractDirectHubUrl(uri: Uri?): String? {
        if (uri == null || anywhere.isRelay(uri) || anywhere.isPairingLink(uri)) return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme == AnywhereShell.HANDOFF_SCHEME && uri.host.equals("hub", ignoreCase = true)) {
            val raw = uri.getQueryParameter("url") ?: return null
            return ServerReach.normalizeHubOrigin(raw)
        }
        if (scheme == "https" || scheme == "http") {
            return ServerReach.normalizeHubOrigin(uri.toString())
        }
        return null
    }

    private fun openDirectHub(hubOrigin: String) {
        val prefs = getSharedPreferences("chattering", Context.MODE_PRIVATE)
        prefs.edit().putString("server", hubOrigin).putString("token", "").putString("mode", "server").apply()
        mode = "server"
        openServer(hubOrigin, "")
    }

    // Hand a URL to whatever app handles it (browser, mail, maps). Returns
    // true when something took it; false lets the WebView load it as the
    // last resort on a device with no handler at all.
    private fun openOutside(url: Uri): Boolean {
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        } catch (_: Exception) {
            false
        }
    }

    // Page-side bridge: a link to another site leaves for the device
    // browser instead of replacing Chattering inside this WebView (which has no
    // way back on a device without a navigation bar). Never fall back to
    // loading an untrusted site in the WebView that exposes native bridges.
    inner class AppBridge {
        /** What another app shared (design/111), once, as JSON: { text, subject,
         *  file: { name, type, size } }; "" when nothing waits. From 0.3.17. */
        @JavascriptInterface
        fun takeShared(): String = share.takeShared()
        /** A piece of the shared file, base64 ("" at its end). */
        @JavascriptInterface
        fun sharedFileChunk(offset: Double, length: Int): String = share.chunk(offset.toLong(), length)
        /** The page has the shared file. */
        @JavascriptInterface
        fun releaseShared() { share.release() }

        /** The full-screen reader is open, or a page was just turned in it
         *  (design/113): the system's bars step aside, the volume keys turn
         *  the pages, and a phone's screen stays on while pages keep
         *  turning. false: the reader closed. From 0.3.17. */
        @JavascriptInterface
        fun setReading(on: Boolean) { runOnUiThread { applyReading(on) } }

        /** This app's version (from 0.3.6; older apps have no version()).
         *  The page compares it with the one its computer knows and offers
         *  the update: the app is not on a store that would update it. */
        @JavascriptInterface
        fun version(): String = BuildConfig.VERSION_NAME

        /** The page's paste field: a pairing link or company Hub URL, opened here. */
        @JavascriptInterface
        fun openLink(url: String) {
            if (!isChatteringOrigin(currentPageUrl)) return
            runOnUiThread {
                val parsed = try { Uri.parse(url) } catch (_: Exception) { null } ?: return@runOnUiThread
                if (anywhere.isPairingLink(parsed)) {
                    openAnywhere(parsed.toString())
                } else {
                    val hub = extractDirectHubUrl(parsed)
                    if (hub != null) openDirectHub(hub)
                }
            }
        }

        /** "Scan the pairing code": Google's scanner; opens an Anywhere pairing link OR a direct Company Hub QR. */
        @JavascriptInterface
        fun scanCode() {
            if (!isChatteringOrigin(currentPageUrl)) return
            runOnUiThread {
                try {
                    val options = com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions.Builder()
                        .setBarcodeFormats(com.google.mlkit.vision.barcode.common.Barcode.FORMAT_QR_CODE)
                        .build()
                    com.google.mlkit.vision.codescanner.GmsBarcodeScanning.getClient(this@MainActivity, options).startScan()
                        .addOnSuccessListener { code ->
                            val text = code.rawValue ?: ""
                            val uri = try { Uri.parse(text) } catch (_: Exception) { null }
                            val hub = extractDirectHubUrl(uri)
                            when {
                                anywhere.isPairingLink(uri) -> openAnywhere(text)
                                hub != null -> openDirectHub(hub)
                                else -> Toast.makeText(this@MainActivity, "That is not a Chattering pairing code or Hub URL.", Toast.LENGTH_LONG).show()
                            }
                        }
                        .addOnFailureListener {
                            Toast.makeText(this@MainActivity, "The scanner is not available here: scan the code with your camera app instead.", Toast.LENGTH_LONG).show()
                        }
                } catch (_: Throwable) {
                    Toast.makeText(this@MainActivity, "The scanner is not available here: scan the code with your camera app instead.", Toast.LENGTH_LONG).show()
                }
            }
        }

        /** A pairing link on the clipboard (the browser's "Use the Android app"
         *  copies it before the download): offered, never used unasked. */
        @JavascriptInterface
        fun clipboardPairingLink(): String {
            if (!isChatteringOrigin(currentPageUrl)) return ""
            return try {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
                val text = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this@MainActivity)?.toString()?.trim() ?: ""
                val uri = try { Uri.parse(text) } catch (_: Exception) { null }
                if (text.length < 400 && anywhere.isPairingLink(uri) && uri?.scheme == "https" && anywhere.isRelay(uri)) text else ""
            } catch (_: Exception) { "" }
        }

        /** Forget the clipboard's link once used or declined. */
        @JavascriptInterface
        fun clearClipboardLink() {
            if (!isChatteringOrigin(currentPageUrl)) return
            runOnUiThread {
                try {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
                    if (Build.VERSION.SDK_INT >= 28) cm.clearPrimaryClip()
                } catch (_: Exception) {}
            }
        }

        /** "Use a server address instead": the form for one server by address. */
        @JavascriptInterface
        fun useServerAddress() {
            if (!isChatteringOrigin(currentPageUrl)) return
            runOnUiThread {
                mode = "server"
                getSharedPreferences("chattering", Context.MODE_PRIVATE).edit().putString("mode", "server").apply()
                connectGeneration++
                conn = Conn.IDLE
                showSetup()
            }
        }

        @JavascriptInterface
        fun openExternal(url: String) {
            if (!isChatteringOrigin(currentPageUrl)) return
            runOnUiThread {
                val parsed = try { Uri.parse(url) } catch (_: Exception) { null } ?: return@runOnUiThread
                if (!openOutside(parsed)) Toast.makeText(this@MainActivity, "No application can open this link.", Toast.LENGTH_LONG).show()
            }
        }
    }

    /**
     * Connects in three steps, each explained on screen: make sure a route
     * exists (start Tailscale if the address needs it), check that the server
     * answers with this token, then load the page. Each failure lands on the
     * setup screen with the actual reason; the network callback and onResume
     * retry it on their own once conditions change.
     */
    private fun openServer(rawBase: String, pin: String, conversationKey: String? = null, rawHash: String? = null) {
        val base = ServerReach.normalizeBase(rawBase)
        if (base.isEmpty()) { showSetup(); return }
        serverBase = base
        serverToken = pin
        pendingKey = conversationKey
        val generation = ++connectGeneration
        conn = Conn.CONNECTING
        error.visibility = View.GONE
        setup.visibility = View.GONE
        val host = ServerReach.host(base)
        // An already loaded page stays on screen while a retry runs behind it.
        if (web.visibility != View.VISIBLE) {
            web.visibility = View.VISIBLE
            showStatus(if (ServerReach.needsTailscale(this, base)) "Starting Tailscale…" else "Connecting to $host…")
        }
        ServerReach.ensure(this, base) { routeOk, note ->
            if (generation != connectGeneration) return@ensure
            if (!routeOk) { fail(note ?: "No route to $host."); return@ensure }
            if (status.visibility == View.VISIBLE) showStatus("Connecting to $host…")
            ServerReach.probe(base, pin) { probe ->
                if (generation != connectGeneration) return@probe
                // When no LAN token was supplied (company HTTPS Hub using OIDC / browser
                // session cookies), HTTP 401/403 from /api/voice/state confirms the Hub
                // is reachable and ready to present its sign-in page (design/133).
                val canLoadWeb = probe.status == 200 || (pin.isEmpty() && (probe.status == 401 || probe.status == 403))
                when {
                    canLoadWeb -> {
                        val hash = when {
                            conversationKey != null -> "#" + Uri.encode(conversationKey)
                            !rawHash.isNullOrEmpty() && rawHash.startsWith("#") -> rawHash
                            else -> ""
                        }
                        val target = if (pin.isEmpty()) "$base/$hash" else "$base/?token=$pin$hash"
                        web.loadUrl(target)
                    }
                    probe.status == 401 || probe.status == 403 -> fail("$host answered, but the token is wrong. Leave token blank for company SSO, or check ~/.cache/chattering/lan-token.")
                    probe.status == null -> fail(reachFailureText(host, probe.error))
                    else -> fail("$host answered with HTTP ${probe.status}.")
                }
            }
        }
    }

    /**
     * Chattering through the encrypted link: the relay's address, with the
     * page served from this app (AnywhereShell). A link (a scanned code) is
     * loaded as is; otherwise the relay this phone last used.
     */
    // A notification tapped while the app was closed: where the shell starts
    // (it reads ?home= and opens that conversation, shell.js boot).
    private fun notificationPath(intent: Intent?): String? {
        val url = intent?.getStringExtra(NotifyService.EXTRA_URL)?.takeIf { it.startsWith("/") && !it.startsWith("//") } ?: return null
        val home = intent?.getStringExtra(NotifyService.EXTRA_HOME) ?: return url
        return "/?home=" + Uri.encode(home) + url.removePrefix("/")
    }

    private fun openAnywhere(link: String?, path: String? = null) {
        val prefs = getSharedPreferences("chattering", Context.MODE_PRIVATE)
        val uri = link?.let { try { anywhere.normalize(Uri.parse(it)) } catch (_: Exception) { null } }
        if (uri != null && uri.scheme == "https" && uri.host != null) {
            anywhere.remember(uri)
            prefs.edit().putString("relay", "https://${uri.host}").apply()
        }
        mode = "anywhere"
        prefs.edit().putString("mode", "anywhere").apply()
        connectGeneration++
        serverBase = ""
        conn = Conn.LOADED
        pageOk = true
        hideFullscreenVideo()
        setup.visibility = View.GONE
        status.visibility = View.GONE
        error.visibility = View.GONE
        web.visibility = View.VISIBLE
        web.loadUrl(uri?.toString() ?: ((prefs.getString("relay", null) ?: AnywhereShell.DEFAULT_RELAY) + (path ?: "/")))
    }

    private fun reachFailureText(host: String, detail: String?): String {
        val where = when {
            ServerReach.isTailnetHost(host) && !ServerReach.hasVpn(this) -> "Tailscale is off, so $host cannot be reached."
            ServerReach.isTailnetHost(host) -> "Tailscale is on but $host does not answer. Is Chattering running there?"
            else -> "$host does not answer on this network. Is Chattering running, and is this device on the same network?"
        }
        return if (detail.isNullOrBlank()) where else "$where ($detail)"
    }

    private fun fail(message: String) {
        conn = Conn.FAILED
        // A page that is still showing stays; a broken or never-loaded one
        // gives way to the setup screen with the reason.
        if (pageOk) status.visibility = View.GONE
        else { showSetup(); showError(message) }
    }

    override fun dispatchGenericMotionEvent(ev: MotionEvent): Boolean {
        val idx = ev.actionIndex
        val toolType = ev.getToolType(idx)
        val stylus = InkOverlay.isStylusTool(toolType)
        if (stylus && ::ink.isInitialized) {
            if (ink.visibility == View.VISIBLE) ink.markStylus()
            val action = ev.actionMasked
            val webReady = ::web.isInitialized && web.visibility == View.VISIBLE
            var lx = 0f
            var ly = 0f
            var haveLocal = false
            if (webReady && (action == MotionEvent.ACTION_HOVER_ENTER || action == MotionEvent.ACTION_HOVER_MOVE)) {
                val now = SystemClock.uptimeMillis()
                if (action == MotionEvent.ACTION_HOVER_ENTER || now - webAtMs > 500L) {
                    web.getLocationInWindow(webAt)
                    webAtMs = now
                }
                lx = ev.getX(idx) - webAt[0]
                ly = ev.getY(idx) - webAt[1]
                haveLocal = true
            }
            val overPaper = haveLocal && ink.region != null && ink.inRegion(lx, ly)
            streamHover(cursorActive && ink.previewSession != 0 && overPaper)
            if (cursorActive && webReady) {
                when (action) {
                    MotionEvent.ACTION_HOVER_EXIT -> {
                        queueCursor(0, 0, "off", false, immediate = true)
                    }
                    MotionEvent.ACTION_HOVER_ENTER, MotionEvent.ACTION_HOVER_MOVE -> {
                        val cssPx = if (ink.cssPx > 0.25f) ink.cssPx else resources.displayMetrics.density
                        val x10 = (lx * 10f / cssPx).roundToInt()
                        val y10 = (ly * 10f / cssPx).roundToInt()
                        val erasing = toolType == MotionEvent.TOOL_TYPE_ERASER
                        queueCursor(x10, y10, "hover", erasing, immediate = action == MotionEvent.ACTION_HOVER_ENTER)
                    }
                }
            }
            // Swallow steady-state 120 Hz stylus hover moves inside the note's
            // writing area (outside holes/popups/HUD) so Chromium WebView does
            // not burn CPU hit-testing and firing pointermove/pointerrawupdate
            // behind our native overlay. Let the first move entering the region
            // pass once so any prior toolbar :hover clears cleanly.
            if (action == MotionEvent.ACTION_HOVER_EXIT) {
                hoverInsideRegion = false
            } else if (action == MotionEvent.ACTION_HOVER_MOVE && overPaper &&
                (ink.visibility == View.VISIBLE || cursorActive)) {
                if (hoverInsideRegion) return true
                hoverInsideRegion = true
            } else if (action == MotionEvent.ACTION_HOVER_MOVE) {
                hoverInsideRegion = false
            }
        }
        return super.dispatchGenericMotionEvent(ev)
    }

    // Finger taps on a note (design/99): two fingers undo, three redo. All
    // down and up within 400 ms, none moving more than 20 dp, no hand-sized
    // contact, no pen meanwhile. Watched here because this layer may keep
    // fingers from the page (a palm right after the pen); the page watches
    // only when this layer is off.
    private var tapT0 = 0L
    private var tapMax = 0
    private var tapBad = false
    private val tapDown = HashMap<Int, FloatArray>()
    // A two-finger tap waits DOUBLE_TAP_MS before it undoes: two of them in
    // quick succession are the AINOTE's own gesture (a full refresh of the
    // e-ink screen), and must not undo. Any touch in that wait cancels it.
    private var pendingUndo: Runnable? = null
    private val DOUBLE_TAP_MS = 260L
    // A finger touch rejected at down (palm or active pen) stays blocked until
    // lift so it never leaks orphan moves into the WebView once the pen leaves.
    private var blockingTouch = false

    private fun watchTap(ev: MotionEvent) {
        val d = resources.displayMetrics.density
        if (ev.actionMasked == MotionEvent.ACTION_HOVER_MOVE) return
        for (i in 0 until ev.pointerCount) {
            if (InkOverlay.isStylusTool(ev.getToolType(i))) { tapBad = true; return }
        }
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                tapDown.clear(); tapT0 = ev.eventTime; tapMax = 0; tapBad = ink.isDrawing()
                // A touch while a two-finger tap waits: a double tap (the refresh), not an undo.
                pendingUndo?.let { web.removeCallbacks(it); pendingUndo = null; tapBad = true }
            }
            MotionEvent.ACTION_CANCEL -> { tapBad = true; tapDown.clear(); return }
        }
        if (ev.actionMasked == MotionEvent.ACTION_DOWN || ev.actionMasked == MotionEvent.ACTION_POINTER_DOWN) {
            val i = ev.actionIndex
            if (ev.getTouchMajor(i) > 46f * d) tapBad = true
            tapDown[ev.getPointerId(i)] = floatArrayOf(ev.getX(i), ev.getY(i))
            tapMax = max(tapMax, ev.pointerCount)
        }
        for (i in 0 until ev.pointerCount) {
            val at = tapDown[ev.getPointerId(i)] ?: continue
            if (Math.hypot((ev.getX(i) - at[0]).toDouble(), (ev.getY(i) - at[1]).toDouble()) > 26.0 * d) tapBad = true
        }
        if (ev.actionMasked == MotionEvent.ACTION_UP) {
            // A pen touching meanwhile is in this same stream (marked bad above);
            // a pen only hovering, held in the tapping hand, does not count.
            val ok = !tapBad && ev.eventTime - tapT0 <= 500 && (tapMax == 2 || tapMax == 3) && !ink.isDrawing()
            tapDown.clear()
            if (ok && tapMax == 3) PageCall.run(web, "w.fileInkGesture&&w.fileInkGesture('redo')")
            if (ok && tapMax == 2) {
                val r = Runnable { pendingUndo = null; PageCall.run(web, "w.fileInkGesture&&w.fileInkGesture('undo')") }
                pendingUndo = r
                web.postDelayed(r, DOUBLE_TAP_MS)
            }
        }
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (ev.actionMasked == MotionEvent.ACTION_DOWN) streamHover(false)
        if (ink.visibility != View.VISIBLE) return super.dispatchTouchEvent(ev)
        watchTap(ev)
        var stylus = false
        for (i in 0 until ev.pointerCount) {
            if (InkOverlay.isStylusTool(ev.getToolType(i))) {
                stylus = true
                break
            }
        }
        // The overlay draws in its own coordinates, which are the page's
        // (both fill the same frame); the activity sees the window's.
        val at = IntArray(2)
        ink.getLocationInWindow(at)
        val local = MotionEvent.obtain(ev)
        local.offsetLocation(-at[0].toFloat(), -at[1].toFloat())
        try {
            val down = ev.actionMasked == MotionEvent.ACTION_DOWN || ev.actionMasked == MotionEvent.ACTION_POINTER_DOWN
            // A line starts only where the page writes; once started it is the
            // overlay's to the end, wherever the pen goes.
            if (ink.isDrawing() || (stylus && down && ink.inRegion(local.getX(local.actionIndex), local.getY(local.actionIndex)))) {
                if (stylus) ink.requestUnbufferedDispatch(ev)
                ink.feed(local)
                return true
            }
        } finally {
            local.recycle()
        }
        val idx = ev.actionIndex
        val finger = ev.getToolType(idx) == MotionEvent.TOOL_TYPE_FINGER
                || ev.getToolType(idx) == MotionEvent.TOOL_TYPE_UNKNOWN
        if (finger) {
            val d = resources.displayMetrics.density
            val since = SystemClock.uptimeMillis() - ink.lastStylusMs
            val palm = ev.getTouchMajor(idx) > 46f * d
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    // Active pen/hover keeps all fingers out (220 ms lets a
                    // deliberate pan follow a stroke immediately on an infinite
                    // canvas); palm-sized contacts stay blocked much longer.
                    blockingTouch = ink.isDrawing() || since < 220L || (palm && since < 1500L)
                    if (blockingTouch) return true
                    // A finger pans/zooms the canvas: the pen's fixed overlay copy goes first.
                    ink.wipeNow()
                }
                MotionEvent.ACTION_POINTER_DOWN -> {
                    if (blockingTouch || ink.isDrawing() || since < 220L) return true
                    ink.wipeNow()
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (blockingTouch) { blockingTouch = false; return true }
                }
                else -> {
                    if (blockingTouch || ink.isDrawing()) return true
                }
            }
        }
        return super.dispatchTouchEvent(ev)
    }

    override fun onDestroy() {
        if (current === this) current = null
        try { Shizuku.removeRequestPermissionResultListener(shizukuPermListener) } catch (_: Throwable) {}
        // No page, no call: its microphone and voice were the page's. (Not
        // on a recreation for a changed setting: the new page takes it up.)
        if (isFinishing && FrogCallService.onCall) FrogCallService.hangUp(this)
        hideFullscreenVideo()
        if (::speech.isInitialized) speech.destroy()
        if (::listen.isInitialized) listen.destroy()
        if (::mic.isInitialized) mic.destroy()
        super.onDestroy()
    }

    // ---- the full-screen reader (design/113) ----
    private var reading = false
    private val readingIdle = Runnable { window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    private fun applyReading(on: Boolean) {
        main.removeCallbacks(readingIdle)
        if (on && !isEinkDevice) {
            // Reading a page takes longer than a screen's timeout; a reader
            // left open and untouched lets the screen sleep after ten minutes.
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            main.postDelayed(readingIdle, 10 * 60 * 1000L)
        } else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (reading == on) return
        reading = on
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        if (on) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else controller.show(WindowInsetsCompat.Type.systemBars())
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        if (reading && (code == KeyEvent.KEYCODE_VOLUME_DOWN || code == KeyEvent.KEYCODE_VOLUME_UP)) {
            if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0 && ::web.isInitialized) {
                PageCall.run(web, "w.ReadingReader&&w.ReadingReader.key('" + (if (code == KeyEvent.KEYCODE_VOLUME_DOWN) "next" else "prev") + "')")
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onBackPressed() {
        when {
            fullscreenView != null -> hideFullscreenVideo()
            setup.visibility == View.VISIBLE && mode == "server" && getSharedPreferences("chattering", Context.MODE_PRIVATE).getString("server", "").isNullOrEmpty() -> openAnywhere(null)
            setup.visibility == View.VISIBLE -> super.onBackPressed()
            // The page goes first (design/58): a sheet, a menu, a picker or a
            // dialog closes; only with nothing open does history move.
            else -> web.evaluateJavascript("!!(window.chatteringBack&&window.chatteringBack())") { handled ->
                if (handled == "true") return@evaluateJavascript
                when {
                    web.canGoBack() -> web.goBack()
                    mode == "anywhere" -> moveTaskToBack(true)
                    else -> { connectGeneration++; conn = Conn.IDLE; showSetup() }
                }
            }
        }
    }
}
