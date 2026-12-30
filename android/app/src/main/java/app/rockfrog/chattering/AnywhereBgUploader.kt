package app.rockfrog.chattering

import android.annotation.SuppressLint
import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * On-demand headless Anywhere uploader owned by [MeetingRecorderService] (design/117).
 *
 * When the phone is paired through Chattering Anywhere (no direct server URL),
 * the pairing key lives inside WebView IndexedDB as a non-extractable ECDSA
 * CryptoKey on the relay's origin. Rather than forcing MainActivity open or
 * burning battery with a full UI WebView, this spins up a tiny off-screen
 * WebView at `https://<relay>/_anywhere/uploader.html` (served straight from
 * signed APK assets via [AnywhereShell]) ONLY while a call is recording or
 * spooled audio is waiting to upload, then destroys it cleanly once drained.
 */
class AnywhereBgUploader(
    private val appContext: Context,
    private val hasPendingWork: () -> Boolean,
    private val isRecordingNow: () -> Boolean,
    private val onStateChanged: () -> Unit,
) {
    companion object {
        private const val TAG = "AnywhereBgUpload"
        private const val WATCHDOG_INTERVAL_MS = 30_000L
        private const val STALL_TIMEOUT_MS = 75_000L
        private const val WAKELOCK_MS = 10 * 60 * 1000L
        private const val MIN_RESTART_GAP_MS = 8_000L
    }

    private val main = Handler(Looper.getMainLooper())
    private val anywhere = AnywhereShell(appContext)

    private var webView: WebView? = null
    private var pageLoaded = false
    private var startedAtMs = 0L
    private var lastActivityMs = 0L
    private var lastShutdownAtMs = 0L
    private var nextAllowedStartMs = 0L
    private var offlineBackoffMs = 0L
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var swHooked = false

    @Volatile var state: String = "idle"; private set
    @Volatile var detail: String = ""; private set

    private val watchdog = object : Runnable {
        override fun run() {
            val wv = webView ?: return
            val now = SystemClock.elapsedRealtime()
            val pending = hasPendingWork() || isRecordingNow()
            if (!pending && now - lastActivityMs > 35_000L) {
                Log.i(TAG, "idle watchdog: tearing down headless uploader")
                destroyOnMain()
                return
            }
            if (pending && now - lastActivityMs > STALL_TIMEOUT_MS) {
                Log.w(TAG, "stalled (${now - lastActivityMs}ms in state=$state); restarting headless uploader")
                destroyOnMain()
                main.postDelayed({ if (hasPendingWork() || isRecordingNow()) kickOnMain(force = true) }, 4_000L)
                return
            }
            // Keep nudging during active recordings / pending work in case a timer slowed under Doze.
            if (pending && pageLoaded) {
                try { wv.evaluateJavascript("window.anywhereBgKick&&window.anywhereBgKick()", null) } catch (_: Throwable) {}
            }
            main.postDelayed(this, WATCHDOG_INTERVAL_MS)
        }
    }

    fun kick(force: Boolean = false) {
        main.post { kickOnMain(force = force) }
    }

    fun onNetworkChanged() {
        main.post {
            offlineBackoffMs = 0L
            nextAllowedStartMs = 0L
            val wv = webView
            if (wv != null && pageLoaded) {
                lastActivityMs = SystemClock.elapsedRealtime()
                refreshLocks()
                try { wv.evaluateJavascript("window.anywhereBgNetwork&&window.anywhereBgNetwork()", null) } catch (_: Throwable) {}
            } else if (hasPendingWork() || isRecordingNow()) {
                kickOnMain(force = true)
            }
        }
    }

    fun shutdown() {
        main.post { destroyOnMain() }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun kickOnMain(force: Boolean) {
        if (!hasPendingWork() && !isRecordingNow()) {
            if (webView == null) {
                state = "idle"
                detail = ""
            }
            return
        }
        val existing = webView
        if (existing != null) {
            refreshLocks()
            if (pageLoaded) {
                try { existing.evaluateJavascript("window.anywhereBgKick&&window.anywhereBgKick()", null) } catch (_: Throwable) {}
            }
            return
        }
        val now = SystemClock.elapsedRealtime()
        if (force) {
            offlineBackoffMs = 0L
            nextAllowedStartMs = 0L
        } else if (!isRecordingNow()) {
            if (now < nextAllowedStartMs) return
            if (lastShutdownAtMs > 0L && now - lastShutdownAtMs < MIN_RESTART_GAP_MS) return
        }

        ensureServiceWorkerIntercept()
        acquireLocks()
        startedAtMs = now
        lastActivityMs = now
        pageLoaded = false
        state = "starting"
        detail = ""
        onStateChanged()

        try {
            val wv = WebView(appContext)
            wv.settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                cacheMode = WebSettings.LOAD_NO_CACHE
            }
            wv.addJavascriptInterface(BgBridge(), "ChatteringMeetingsBg")
            wv.webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(cm: ConsoleMessage?): Boolean {
                    if (cm != null) {
                        val msg = "${cm.message()} (${cm.sourceId()}:${cm.lineNumber()})"
                        if (cm.messageLevel() == ConsoleMessage.MessageLevel.ERROR) Log.w(TAG, msg)
                        else Log.d(TAG, msg)
                    }
                    return true
                }
            }
            wv.webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? =
                    anywhere.intercept(request)

                override fun onPageFinished(view: WebView?, url: String?) {
                    if (webView !== wv) return
                    pageLoaded = true
                    lastActivityMs = SystemClock.elapsedRealtime()
                }
            }
            wv.onResume()
            webView = wv
            val url = NotifyService.relay(appContext).trimEnd('/') + "/_anywhere/uploader.html"
            Log.i(TAG, "starting headless Anywhere uploader -> $url")
            wv.loadUrl(url)
            main.removeCallbacks(watchdog)
            main.postDelayed(watchdog, WATCHDOG_INTERVAL_MS)
        } catch (t: Throwable) {
            Log.w(TAG, "failed to create headless WebView: $t")
            state = "error"
            detail = t.message ?: "webview failed"
            destroyOnMain()
            onStateChanged()
        }
    }

    private fun ensureServiceWorkerIntercept() {
        if (swHooked) return
        swHooked = true
        try {
            ServiceWorkerController.getInstance().setServiceWorkerClient(object : ServiceWorkerClient() {
                override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? =
                    anywhere.intercept(request)
            })
        } catch (t: Throwable) {
            Log.w(TAG, "ServiceWorkerClient hook: $t")
        }
    }

    private fun destroyOnMain(preserveState: String? = null) {
        main.removeCallbacks(watchdog)
        val wv = webView
        webView = null
        pageLoaded = false
        lastShutdownAtMs = SystemClock.elapsedRealtime()
        if (wv != null) {
            try { wv.evaluateJavascript("window.anywhereBgStop&&window.anywhereBgStop()", null) } catch (_: Throwable) {}
            try { wv.stopLoading() } catch (_: Throwable) {}
            try { wv.removeJavascriptInterface("ChatteringMeetingsBg") } catch (_: Throwable) {}
            try { wv.loadUrl("about:blank") } catch (_: Throwable) {}
            try { wv.onPause() } catch (_: Throwable) {}
            try { wv.destroy() } catch (_: Throwable) {}
        }
        releaseLocks()
        if (preserveState != null) {
            state = preserveState
        } else if (state != "unpaired" && state != "offline" && state != "error") {
            state = "idle"
            detail = ""
        }
        onStateChanged()
    }

    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "chattering:meeting-bg-upload")
                    ?.apply { setReferenceCounted(false) }
            }
            wakeLock?.acquire(WAKELOCK_MS)
        } catch (_: Throwable) {}
        try {
            if (wifiLock == null) {
                val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                @Suppress("DEPRECATION")
                val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
                wifiLock = wm?.createWifiLock(mode, "chattering:meeting-bg-upload")
                    ?.apply { setReferenceCounted(false) }
            }
            if (wifiLock?.isHeld == false) wifiLock?.acquire()
        } catch (_: Throwable) {}
    }

    private fun refreshLocks() {
        try { wakeLock?.acquire(WAKELOCK_MS) } catch (_: Throwable) {}
    }

    private fun releaseLocks() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Throwable) {}
        try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Throwable) {}
    }

    inner class BgBridge {
        @JavascriptInterface
        fun pendingSpool(): String = MeetingRecorderService.listPendingSpoolJson(appContext)

        @JavascriptInterface
        fun readSpoolPcm(localId: String, pcmName: String): String =
            MeetingRecorderService.readSpoolPcmBase64(appContext, localId, pcmName)

        @JavascriptInterface
        fun setSpoolRemoteId(localId: String, remoteId: String) {
            MeetingRecorderService.setSpoolRemoteId(appContext, localId, remoteId)
        }

        @JavascriptInterface
        fun ackSpoolChunk(localId: String, metaName: String, pcmName: String) {
            MeetingRecorderService.ackSpoolChunk(appContext, localId, metaName, pcmName)
        }

        @JavascriptInterface
        fun ackSpoolDone(localId: String) {
            MeetingRecorderService.ackSpoolSessionDone(appContext, localId)
        }

        @JavascriptInterface
        fun onRemoteStop(localId: String, remoteId: String) {
            MeetingRecorderService.handleRemoteStop(appContext, localId, remoteId)
        }

        @JavascriptInterface
        fun isRecording(): Boolean = isRecordingNow()

        @JavascriptInterface
        fun onProgress() {
            lastActivityMs = SystemClock.elapsedRealtime()
            main.post {
                offlineBackoffMs = 0L
                nextAllowedStartMs = 0L
                refreshLocks()
            }
        }

        @JavascriptInterface
        fun onState(newState: String, newDetail: String) {
            val cleanState = newState.take(40)
            val cleanDetail = newDetail.take(160)
            state = cleanState
            detail = cleanDetail
            lastActivityMs = SystemClock.elapsedRealtime()
            Log.i(TAG, "state=$cleanState ${if (cleanDetail.isNotEmpty()) "($cleanDetail)" else ""}")
            main.post { onStateChanged() }
        }

        @JavascriptInterface
        fun requestShutdown(reason: String, restartIfPending: Boolean) {
            main.post {
                val moreWork = hasPendingWork() || isRecordingNow()
                val cleanReason = reason.take(40)
                val now = SystemClock.elapsedRealtime()
                Log.i(TAG, "shutdown requested (reason=$cleanReason, restart=$restartIfPending, moreWork=$moreWork)")
                destroyOnMain(preserveState = cleanReason.ifEmpty { null })
                if ((restartIfPending && moreWork) || isRecordingNow()) {
                    // Work arrived right as the previous uploader closed — start fresh!
                    offlineBackoffMs = 0L
                    nextAllowedStartMs = 0L
                    kickOnMain(force = true)
                    return@post
                }
                when (cleanReason) {
                    "offline" -> {
                        offlineBackoffMs = if (offlineBackoffMs == 0L) 2 * 60_000L
                            else minOf(15 * 60_000L, offlineBackoffMs * 2)
                        nextAllowedStartMs = now + offlineBackoffMs
                    }
                    "unpaired", "error" -> {
                        nextAllowedStartMs = now + 30 * 60_000L
                    }
                    else -> {
                        offlineBackoffMs = 0L
                        nextAllowedStartMs = now + MIN_RESTART_GAP_MS
                    }
                }
            }
        }
    }
}
