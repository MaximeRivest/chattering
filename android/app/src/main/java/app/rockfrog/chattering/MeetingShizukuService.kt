package app.rockfrog.chattering

import android.annotation.SuppressLint
import android.content.AttributionSource
import android.content.Context
import android.content.ContextWrapper
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.Process
import android.os.SystemClock
import androidx.annotation.Keep
import org.json.JSONObject
import java.io.OutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import kotlin.math.abs

/**
 * Shizuku UserService running inside uid 2000 (com.android.shell).
 *
 * Holds CAPTURE_AUDIO_OUTPUT, MODIFY_AUDIO_ROUTING, RECORD_BACKGROUND_AUDIO,
 * and QUERY_AUDIO_STATE on unrooted Android, enabling:
 *  - Silent dual-track cellular call capture (VOICE_UPLINK + VOICE_DOWNLINK,
 *    with automatic VOICE_CALL fallback if a modem/BT path leaves downlink quiet)
 *  - Silent dual-track VoIP call capture (Messenger, WhatsApp, Zoom, Google Meet,
 *    Slack Huddle, Discord) via AudioPolicy LOOP_BACK | RENDER on
 *    USAGE_VOICE_COMMUNICATION + simultaneous MIC—works on earpiece, earbuds,
 *    or speakerphone without muting call audio.
 */
@Keep
class MeetingShizukuService @Keep constructor(private val injectedCtx: Context?) : IMeetingAudioCapture.Stub() {

    @Keep
    constructor() : this(null)

    companion object {
        private const val RATE = 16000
        private const val FRAME_SAMPLES = 1600 // 100 ms @ 16 kHz
        // Only fall back from VOICE_DOWNLINK to combined VOICE_CALL after 15 s of
        // active mic speech with zero downlink samples (never while ringing/waiting!).
        private const val DOWNLINK_FALLBACK_AFTER_MIC_MS = 15_000L

        private val DEDICATED_CALL_APPS = mapOf(
            "com.facebook.orca" to "Messenger",
            "com.facebook.mlite" to "Messenger",
            "com.facebook.katana" to "Messenger",
            "com.whatsapp" to "WhatsApp",
            "com.whatsapp.w4b" to "WhatsApp",
            "us.zoom.videomeetings" to "Zoom",
            "com.google.android.apps.tachyon" to "Google Meet",
            "com.google.android.apps.meetings" to "Google Meet",
            "com.Slack" to "Slack Huddle",
            "com.discord" to "Discord",
            "com.microsoft.teams" to "Microsoft Teams",
            "org.thoughtcrime.securesms" to "Signal",
            "org.telegram.messenger" to "Telegram",
            "org.telegram.messenger.web" to "Telegram",
            "com.viber.voip" to "Viber",
            "com.skype.raider" to "Skype",
        )

        private val BROWSER_CALL_APPS = mapOf(
            "com.android.chrome" to "Browser call",
            "com.sec.android.app.sbrowser" to "Browser call",
            "org.mozilla.firefox" to "Browser call",
            "com.brave.browser" to "Browser call",
        )

        private val KNOWN_CALL_APPS = DEDICATED_CALL_APPS + BROWSER_CALL_APPS
    }

    private val lock = Any()
    private val active = AtomicBoolean(false)
    @Volatile private var shellCtxCache: Context? = null
    @Volatile private var currentMode: String = "idle"
    @Volatile private var lastError: String = ""
    @Volatile private var micPeak: Int = 0
    @Volatile private var sysPeak: Int = 0
    @Volatile private var micActiveSinceMs: Long = 0L

    private var audioPolicy: Any? = null
    private var micRecord: AudioRecord? = null
    @Volatile private var sysRecord: AudioRecord? = null
    private var micPipe: ParcelFileDescriptor? = null
    private var sysPipe: ParcelFileDescriptor? = null
    private var micThread: Thread? = null
    private var sysThread: Thread? = null

    @SuppressLint("PrivateApi", "BlockedPrivateApi", "DiscouragedPrivateApi")
    private fun shellContext(): Context {
        shellCtxCache?.let { return it }
        if (Looper.getMainLooper() == null) {
            try { Looper.prepareMainLooper() } catch (_: Throwable) {}
        }
        val base: Context = try {
            val atCls = Class.forName("android.app.ActivityThread")
            val current = atCls.getDeclaredMethod("currentActivityThread").apply { isAccessible = true }.invoke(null)
                ?: atCls.getDeclaredMethod("systemMain").apply { isAccessible = true }.invoke(null)
            val sysCtx = atCls.getDeclaredMethod("getSystemContext").invoke(current) as Context
            sysCtx.createPackageContext("com.android.shell", Context.CONTEXT_IGNORE_SECURITY)
        } catch (_: Throwable) {
            injectedCtx ?: throw IllegalStateException("No Android context available in Shizuku service")
        }

        val uid = Process.myUid()
        val pkg = if (uid == 2000) "com.android.shell" else base.packageName
        if (Build.VERSION.SDK_INT >= 31 && uid == 2000) {
            val attr = AttributionSource.Builder(uid).setPackageName(pkg).build()
            try {
                val ciCls = Class.forName("android.app.ContextImpl")
                ciCls.getDeclaredField("mOpPackageName").apply { isAccessible = true }.set(base, pkg)
                try {
                    ciCls.getDeclaredField("mAttributionSource").apply { isAccessible = true }.set(base, attr)
                } catch (_: Throwable) {}
            } catch (_: Throwable) {}
            val wrapped = object : ContextWrapper(base) {
                override fun getPackageName(): String = pkg
                override fun getOpPackageName(): String = pkg
                override fun getAttributionSource(): AttributionSource = attr
            }
            shellCtxCache = wrapped
            return wrapped
        }
        shellCtxCache = base
        return base
    }

    private fun pcmFormatIn(): AudioFormat = AudioFormat.Builder()
        .setSampleRate(RATE)
        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .build()

    @SuppressLint("MissingPermission")
    private fun buildSourceRecord(ctx: Context, source: Int): AudioRecord {
        val fmt = pcmFormatIn()
        val minBuf = maxOf(AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT), 6400)
        val b = AudioRecord.Builder()
            .setAudioSource(source)
            .setAudioFormat(fmt)
            .setBufferSizeInBytes(minBuf * 4)
        if (Build.VERSION.SDK_INT >= 31) b.setContext(ctx)
        val rec = b.build()
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            rec.release()
            throw IllegalStateException("AudioRecord init failed for source=$source")
        }
        return rec
    }

    @SuppressLint("PrivateApi", "BlockedPrivateApi", "DiscouragedPrivateApi", "MissingPermission")
    private fun openVoipLoopback(ctx: Context): Pair<Any, AudioRecord> {
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val ruleCls = Class.forName("android.media.audiopolicy.AudioMixingRule")
        val ruleBuilderCls = Class.forName("android.media.audiopolicy.AudioMixingRule\$Builder")
        val ruleBuilder = ruleBuilderCls.getConstructor().newInstance()
        val addRule = ruleBuilderCls.getMethod("addRule", AudioAttributes::class.java, Int::class.javaPrimitiveType)
        val matchUsage = ruleCls.getField("RULE_MATCH_ATTRIBUTE_USAGE").getInt(null)
        val usages = intArrayOf(
            AudioAttributes.USAGE_VOICE_COMMUNICATION,
            AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING,
            AudioAttributes.USAGE_MEDIA,
            AudioAttributes.USAGE_GAME,
            AudioAttributes.USAGE_UNKNOWN,
        )
        for (u in usages) {
            addRule.invoke(ruleBuilder, AudioAttributes.Builder().setUsage(u).build(), matchUsage)
        }
        try {
            ruleBuilderCls.getMethod("allowPrivilegedPlaybackCapture", Boolean::class.javaPrimitiveType)
                .invoke(ruleBuilder, true)
        } catch (_: Throwable) {}
        val rule = ruleBuilderCls.getMethod("build").invoke(ruleBuilder)

        val mixCls = Class.forName("android.media.audiopolicy.AudioMix")
        val mixBuilderCls = Class.forName("android.media.audiopolicy.AudioMix\$Builder")
        val mixBuilder = mixBuilderCls.getConstructor(ruleCls).newInstance(rule)
        val fmt = pcmFormatIn()
        mixBuilderCls.getMethod("setFormat", AudioFormat::class.java).invoke(mixBuilder, fmt)
        val routeLoopBack = mixCls.getField("ROUTE_FLAG_LOOP_BACK").getInt(null)
        val routeRender = mixCls.getField("ROUTE_FLAG_RENDER").getInt(null)
        mixBuilderCls.getMethod("setRouteFlags", Int::class.javaPrimitiveType)
            .invoke(mixBuilder, routeLoopBack or routeRender)
        val mix = mixBuilderCls.getMethod("build").invoke(mixBuilder)

        val policyCls = Class.forName("android.media.audiopolicy.AudioPolicy")
        val policyBuilderCls = Class.forName("android.media.audiopolicy.AudioPolicy\$Builder")
        val policyBuilder = policyBuilderCls.getConstructor(Context::class.java).newInstance(ctx)
        policyBuilderCls.getMethod("addMix", mixCls).invoke(policyBuilder, mix)
        val policy = policyBuilderCls.getMethod("build").invoke(policyBuilder)!!

        val rc = AudioManager::class.java.getMethod("registerAudioPolicy", policyCls).invoke(am, policy) as Int
        if (rc != 0) throw IllegalStateException("registerAudioPolicy failed rc=$rc")

        try {
            val addr = mixCls.getMethod("getRegistration").invoke(mix) as String
            val aab = AudioAttributes.Builder()
            AudioAttributes.Builder::class.java.getMethod("setInternalCapturePreset", Int::class.javaPrimitiveType)
                .invoke(aab, MediaRecorder.AudioSource.REMOTE_SUBMIX)
            AudioAttributes.Builder::class.java.getMethod("addTag", String::class.java).invoke(aab, "addr=$addr")
            AudioAttributes.Builder::class.java.getMethod("addTag", String::class.java).invoke(aab, "fixedVolume")
            val minBuf = maxOf(AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT), 6400)
            val rb = AudioRecord.Builder().setAudioFormat(fmt).setBufferSizeInBytes(minBuf * 4)
            if (Build.VERSION.SDK_INT >= 31) rb.setContext(ctx)
            AudioRecord.Builder::class.java.getMethod("setAudioAttributes", AudioAttributes::class.java)
                .invoke(rb, aab.build())
            val sinkRec = rb.build()
            if (sinkRec.state != AudioRecord.STATE_INITIALIZED) {
                sinkRec.release()
                throw IllegalStateException("Loopback AudioRecord init failed")
            }
            return policy to sinkRec
        } catch (t: Throwable) {
            unregisterPolicyQuietly(am, policy)
            throw t
        }
    }

    private fun unregisterPolicyQuietly(am: AudioManager, policy: Any?) {
        if (policy == null) return
        try {
            val policyCls = Class.forName("android.media.audiopolicy.AudioPolicy")
            AudioManager::class.java.getMethod("unregisterAudioPolicyAsync", policyCls).invoke(am, policy)
        } catch (_: Throwable) {}
    }

    private fun isPlaybackActive(
        p: Any,
        isActiveMethod: java.lang.reflect.Method?,
        getStateMethod: java.lang.reflect.Method?,
    ): Boolean {
        if (isActiveMethod != null) {
            try {
                (isActiveMethod.invoke(p) as? Boolean)?.let { return it }
            } catch (_: Throwable) {}
        }
        if (getStateMethod != null) {
            try {
                // AudioPlaybackConfiguration.PLAYER_STATE_STARTED == 2
                (getStateMethod.invoke(p) as? Int)?.let { return it == 2 }
            } catch (_: Throwable) {}
        }
        return p.toString().contains("state:started")
    }

    private fun isSoundPoolPlayer(
        p: Any,
        getTypeMethod: java.lang.reflect.Method?,
    ): Boolean {
        if (getTypeMethod != null) {
            try {
                // AudioPlaybackConfiguration.PLAYER_TYPE_JAM_SOUNDPOOL == 3
                (getTypeMethod.invoke(p) as? Int)?.let { return it == 3 }
            } catch (_: Throwable) {}
        }
        return p.toString().contains("SoundPool")
    }

    private data class CallDetection(
        val kind: String,
        val appName: String?,
        val audioMode: Int,
        val voipPkg: String? = null,
        val activeRecCount: Int = 0,
        val activeVoipPlayCount: Int = 0,
    )

    private fun detectActiveCall(ctx: Context): CallDetection {
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val mode = try { am.mode } catch (_: Throwable) { AudioManager.MODE_NORMAL }
        if (mode == AudioManager.MODE_IN_CALL) {
            return CallDetection("cellular", "Phone call", mode)
        }

        // Inspect active VoIP playback & recording streams (Messenger, WhatsApp, Zoom, Meet, Slack, Discord).
        // As uid 2000 (MODIFY_AUDIO_ROUTING), getActivePlaybackConfigurations() includes idle/paused
        // SoundPools and MediaPlayers; we must require an actually started, non-SoundPool
        // USAGE_VOICE_COMMUNICATION stream (never USAGE_VOICE_COMMUNICATION_SIGNALLING tones).
        val pm = ctx.packageManager
        val myPkg = "app.rockfrog.chattering"
        var chatteringActive = false

        val recordingPkgs = LinkedHashSet<String>()
        var recDedicatedPkg: String? = null
        var recBrowserPkg: String? = null
        var recAnyPkg: String? = null

        try {
            val recs = am.activeRecordingConfigurations
            val getUid = recs.firstOrNull()?.javaClass?.let { cls ->
                try { cls.getMethod("getClientUid") } catch (_: Throwable) { null }
            }
            for (r in recs) {
                val uid = try { getUid?.invoke(r) as? Int ?: -1 } catch (_: Throwable) { -1 }
                if (uid == Process.myUid() || uid < 10000) continue
                val pkgs = try { pm.getPackagesForUid(uid) } catch (_: Throwable) { null } ?: continue
                if (pkgs.any { it == myPkg }) { chatteringActive = true; continue }
                recordingPkgs.addAll(pkgs)
                if (recDedicatedPkg == null) recDedicatedPkg = pkgs.firstOrNull { DEDICATED_CALL_APPS.containsKey(it) }
                if (recBrowserPkg == null) recBrowserPkg = pkgs.firstOrNull { BROWSER_CALL_APPS.containsKey(it) }
                if (recAnyPkg == null) recAnyPkg = pkgs.firstOrNull()
            }
        } catch (_: Throwable) {}

        var activeVoipPlayCount = 0
        var playDedicatedPkg: String? = null
        var playBrowserPkg: String? = null
        var playAnyPkg: String? = null

        try {
            val plays = am.activePlaybackConfigurations
            val sampleCls = plays.firstOrNull()?.javaClass
            val getUid = sampleCls?.let { cls -> try { cls.getMethod("getClientUid") } catch (_: Throwable) { null } }
            val isActiveM = sampleCls?.let { cls -> try { cls.getMethod("isActive") } catch (_: Throwable) { null } }
            val getStateM = sampleCls?.let { cls -> try { cls.getMethod("getPlayerState") } catch (_: Throwable) { null } }
            val getTypeM = sampleCls?.let { cls -> try { cls.getMethod("getPlayerType") } catch (_: Throwable) { null } }
            for (p in plays) {
                if (p.audioAttributes.usage != AudioAttributes.USAGE_VOICE_COMMUNICATION) continue
                if (!isPlaybackActive(p, isActiveM, getStateM)) continue
                if (isSoundPoolPlayer(p, getTypeM)) continue
                val uid = try { getUid?.invoke(p) as? Int ?: -1 } catch (_: Throwable) { -1 }
                if (uid == Process.myUid()) continue
                val pkgs = if (uid >= 10000) try { pm.getPackagesForUid(uid) } catch (_: Throwable) { null } else null
                if (pkgs != null && pkgs.any { it == myPkg }) { chatteringActive = true; continue }
                activeVoipPlayCount++
                if (pkgs != null) {
                    if (playDedicatedPkg == null) playDedicatedPkg = pkgs.firstOrNull { DEDICATED_CALL_APPS.containsKey(it) }
                    if (playBrowserPkg == null) playBrowserPkg = pkgs.firstOrNull { BROWSER_CALL_APPS.containsKey(it) }
                    if (playAnyPkg == null) playAnyPkg = pkgs.firstOrNull()
                }
            }
        } catch (_: Throwable) {}

        if (mode == AudioManager.MODE_IN_COMMUNICATION) {
            val voipPkg = recDedicatedPkg ?: playDedicatedPkg ?: recBrowserPkg ?: playBrowserPkg ?: recAnyPkg ?: playAnyPkg
            if (voipPkg == null && chatteringActive) {
                return CallDetection("idle", null, mode, null, recordingPkgs.size, activeVoipPlayCount)
            }
            val appName = voipPkg?.let { KNOWN_CALL_APPS[it] ?: friendlyLabel(ctx, it) } ?: "Voice call"
            return CallDetection("voip", appName, mode, voipPkg, recordingPkgs.size, activeVoipPlayCount)
        }

        // Outside MODE_IN_COMMUNICATION (e.g. speakerphone VoIP on OEMs that stay in MODE_NORMAL),
        // only trust an actively started, non-SoundPool USAGE_VOICE_COMMUNICATION stream belonging
        // to a known call app (and for browsers, also require active mic capture from that browser).
        if (activeVoipPlayCount > 0) {
            val knownPkg = playDedicatedPkg
                ?: recDedicatedPkg
                ?: playBrowserPkg?.takeIf { recordingPkgs.contains(it) }
            if (knownPkg != null) {
                val appName = KNOWN_CALL_APPS[knownPkg] ?: friendlyLabel(ctx, knownPkg)
                return CallDetection("voip", appName, mode, knownPkg, recordingPkgs.size, activeVoipPlayCount)
            }
        }
        return CallDetection("idle", null, mode, null, recordingPkgs.size, activeVoipPlayCount)
    }

    private fun friendlyLabel(ctx: Context, pkg: String): String = try {
        val ai = ctx.packageManager.getApplicationInfo(pkg, 0)
        ctx.packageManager.getApplicationLabel(ai).toString().trim().ifEmpty { pkg }
    } catch (_: Throwable) {
        pkg.substringAfterLast('.')
    }

    override fun getStatus(): String {
        val out = JSONObject()
        out.put("uid", Process.myUid())
        out.put("recording", active.get())
        out.put("mode", currentMode)
        out.put("micPeak", micPeak)
        out.put("sysPeak", sysPeak)
        out.put("lastError", lastError)
        try {
            val ctx = shellContext()
            val det = detectActiveCall(ctx)
            out.put("audioMode", det.audioMode)
            out.put("callKind", det.kind)
            if (det.appName != null) out.put("sourceApp", det.appName)
            if (det.voipPkg != null) out.put("voipPkg", det.voipPkg)
            out.put("activeRecCount", det.activeRecCount)
            out.put("activeVoipPlayCount", det.activeVoipPlayCount)
        } catch (t: Throwable) {
            out.put("callKind", "idle")
            out.put("statusError", t.message ?: t.javaClass.simpleName)
        }
        return out.toString()
    }

    override fun startCapture(
        mode: String?,
        micWrite: ParcelFileDescriptor?,
        sysWrite: ParcelFileDescriptor?,
    ): String {
        stopCapture()
        val chosen = (mode ?: "voip").lowercase()
        synchronized(lock) {
            try {
                val ctx = shellContext()
                lastError = ""
                micPeak = 0
                sysPeak = 0
                micActiveSinceMs = 0L
                micPipe = micWrite
                sysPipe = sysWrite

                when (chosen) {
                    "cellular" -> {
                        val up = try {
                            buildSourceRecord(ctx, MediaRecorder.AudioSource.VOICE_UPLINK)
                        } catch (_: Throwable) {
                            buildSourceRecord(ctx, MediaRecorder.AudioSource.MIC)
                        }
                        val down = try {
                            buildSourceRecord(ctx, MediaRecorder.AudioSource.VOICE_DOWNLINK)
                        } catch (_: Throwable) {
                            buildSourceRecord(ctx, MediaRecorder.AudioSource.VOICE_CALL)
                        }
                        micRecord = up
                        sysRecord = down
                        active.set(true)
                        currentMode = "cellular"
                        val startGate = CountDownLatch(2)
                        micThread = spawnReader("shizuku-mic", up, micWrite, isMic = true, cellularFallback = false, ctx = ctx, startGate = startGate)
                        sysThread = spawnReader("shizuku-sys", down, sysWrite, isMic = false, cellularFallback = true, ctx = ctx, startGate = startGate)
                    }
                    "voip" -> {
                        val (pol, sinkRec) = openVoipLoopback(ctx)
                        audioPolicy = pol
                        sysRecord = sinkRec
                        val mic = try {
                            buildSourceRecord(ctx, MediaRecorder.AudioSource.MIC)
                        } catch (_: Throwable) {
                            try {
                                buildSourceRecord(ctx, MediaRecorder.AudioSource.VOICE_RECOGNITION)
                            } catch (_: Throwable) {
                                buildSourceRecord(ctx, MediaRecorder.AudioSource.VOICE_COMMUNICATION)
                            }
                        }
                        micRecord = mic
                        active.set(true)
                        currentMode = "voip"
                        val startGate = CountDownLatch(2)
                        micThread = spawnReader("shizuku-mic", mic, micWrite, isMic = true, cellularFallback = false, ctx = ctx, startGate = startGate)
                        sysThread = spawnReader("shizuku-sys", sinkRec, sysWrite, isMic = false, cellularFallback = false, ctx = ctx, startGate = startGate)
                    }
                    else -> {
                        val mic = buildSourceRecord(ctx, MediaRecorder.AudioSource.MIC)
                        micRecord = mic
                        try { sysWrite?.close() } catch (_: Throwable) {}
                        sysPipe = null
                        active.set(true)
                        currentMode = "room"
                        micThread = spawnReader("shizuku-mic", mic, micWrite, isMic = true, cellularFallback = false, ctx = ctx, startGate = null)
                    }
                }
                return JSONObject().put("ok", true).put("mode", currentMode).toString()
            } catch (t: Throwable) {
                lastError = "${t.javaClass.simpleName}: ${t.message}"
                stopCaptureLocked()
                return JSONObject().put("ok", false).put("error", lastError).toString()
            }
        }
    }

    private fun spawnReader(
        name: String,
        initialRecord: AudioRecord,
        pfd: ParcelFileDescriptor?,
        isMic: Boolean,
        cellularFallback: Boolean,
        ctx: Context,
        startGate: CountDownLatch?,
    ): Thread = thread(name = name, isDaemon = true) {
        var rec = initialRecord
        val out: OutputStream? = pfd?.let { ParcelFileDescriptor.AutoCloseOutputStream(it) }
        val samples = ShortArray(FRAME_SAMPLES)
        val bytes = ByteArray(FRAME_SAMPLES * 2)
        var sawNonZero = false
        var switchedFallback = false
        try {
            // Synchronize both AudioRecord.startRecording() calls to the same instant
            // so mic and system tracks begin aligned at t = 0.
            if (startGate != null) {
                startGate.countDown()
                try { startGate.await(500, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
            }
            rec.startRecording()
            while (active.get()) {
                val n = rec.read(samples, 0, samples.size)
                if (n <= 0) {
                    if (n < 0) break
                    continue
                }
                var peak = 0
                var bi = 0
                for (i in 0 until n) {
                    val s = samples[i].toInt()
                    val a = abs(s)
                    if (a > peak) peak = a
                    bytes[bi++] = (s and 0xff).toByte()
                    bytes[bi++] = ((s ushr 8) and 0xff).toByte()
                }
                if (isMic) {
                    micPeak = peak
                    if (peak > 400 && micActiveSinceMs == 0L) {
                        micActiveSinceMs = SystemClock.elapsedRealtime()
                    }
                } else {
                    sysPeak = peak
                }
                if (peak > 8) sawNonZero = true

                // Only switch VOICE_DOWNLINK -> combined VOICE_CALL if the call is clearly
                // answered (mic has active speech) AND downlink stays 100% digital zero for
                // 15 s — prevents ringing delays from ruining dual-track isolation.
                val micSince = micActiveSinceMs
                if (cellularFallback && !sawNonZero && !switchedFallback &&
                    micSince > 0L && SystemClock.elapsedRealtime() - micSince >= DOWNLINK_FALLBACK_AFTER_MIC_MS) {
                    switchedFallback = true
                    try {
                        val fallback = buildSourceRecord(ctx, MediaRecorder.AudioSource.VOICE_CALL)
                        try { rec.stop() } catch (_: Throwable) {}
                        try { rec.release() } catch (_: Throwable) {}
                        rec = fallback
                        sysRecord = rec
                        rec.startRecording()
                        continue
                    } catch (_: Throwable) {}
                }

                if (out != null) {
                    out.write(bytes, 0, n * 2)
                }
            }
        } catch (t: Throwable) {
            if (active.get()) lastError = "$name: ${t.message ?: t.javaClass.simpleName}"
        } finally {
            try { rec.stop() } catch (_: Throwable) {}
            try { rec.release() } catch (_: Throwable) {}
            try { out?.close() } catch (_: Throwable) {}
        }
    }

    override fun stopCapture() {
        synchronized(lock) { stopCaptureLocked() }
    }

    private fun stopCaptureLocked() {
        active.set(false)
        currentMode = "idle"
        micActiveSinceMs = 0L
        micRecord?.let { r -> try { r.stop() } catch (_: Throwable) {} }
        sysRecord?.let { r -> try { r.stop() } catch (_: Throwable) {} }
        val mt = micThread
        val st = sysThread
        try { mt?.join(300) } catch (_: InterruptedException) {}
        try { st?.join(300) } catch (_: InterruptedException) {}
        val pol = audioPolicy
        audioPolicy = null
        if (pol != null) {
            try {
                val am = shellContext().getSystemService(Context.AUDIO_SERVICE) as AudioManager
                unregisterPolicyQuietly(am, pol)
            } catch (_: Throwable) {}
        }
        try { micPipe?.close() } catch (_: Throwable) {}
        try { sysPipe?.close() } catch (_: Throwable) {}
        micPipe = null
        sysPipe = null
        micRecord = null
        sysRecord = null
        micThread = null
        sysThread = null
    }

    override fun destroy() {
        stopCapture()
        System.exit(0)
    }
}
