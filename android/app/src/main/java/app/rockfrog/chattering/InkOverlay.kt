package app.rockfrog.chattering

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.os.SystemClock
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * The pen's live line over a handwritten note (design/98).
 *
 * The page asks for it (ChatteringInk.setEnabled) and says where the pen
 * writes (setRegion, in css pixels): only there does the pen draw here;
 * elsewhere it stays a pointer for the page. While the pen moves, the line
 * is drawn as fast as this device can:
 *   - on an e-ink panel with a Rockchip overlay (/dev/ebc: the AINOTE 2),
 *     straight onto the panel's overlay (EbcNib, the handwriting keyboard's
 *     nib): a few pixels in one small rectangle on the fast waveform,
 *     bypassing the compositor and the panel's slow full-frame update;
 *   - elsewhere, on this view, with unbuffered input.
 * When the pen lifts, the line goes to the page (Listener) with its pressure
 * and timing; the page settles it, paints it and says so (strokeDrawn). This
 * copy is wiped only once the pen has rested a moment (WIPE_MS), so while
 * writing nothing blinks, and afterwards the panel shows one copy of a line.
 */
class InkOverlay @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : View(context, attrs) {
    fun interface Listener {
        /** pen: the pen the line was drawn with ("lasso": a selection loop, not ink). */
        fun onStroke(packed: String, erase: Boolean, pen: String)
    }

    var listener: Listener? = null
    // Optional, transient pen motion for another screen. The ordinary
    // Listener still gets the full, unsplit line, even if a preview is lost.
    // Passes (generation, session, start, samples) so the host can notify
    // onPreviewDone(generation) once evaluateJavascript finishes (1-in-flight).
    var onPreview: ((Int, Int, Boolean, String, Int, Int) -> Unit)? = null
    // Called as soon as a stylus stroke touches down inside the writing region
    // so any queued hover IPC can be dropped before preview/stroke begins.
    var onStrokeStart: (() -> Unit)? = null
    // Optional transient stylus contact cursor (used when preview is off:
    // eraser, lasso, or clearing the local hover ring on touch-down).
    var onCursor: ((Int, Int, String, Boolean) -> Unit)? = null
    var cursorActive = false
    var previewSession = 0
    private var lineSession = 0
    private var sentPoints = 0
    private var previewAt = 0L
    private var previewInFlight = false
    private var previewScheduled = false
    private val flushPreview = Runnable {
        previewScheduled = false
        if (drawing || pendingUp) preview(force = true)
    }
    private var previewGen = 0
    private var cursorAt = 0L
    var erase = false
    /**
     * Where the pen writes, in the page's css pixels (= dp), as the page
     * says (ChatteringInk.setRegion). Outside it the pen is a pointer again:
     * the toolbar, menus and links under it take its taps. Null: everywhere
     * (an older page that never set one).
     */
    var region: RectF? = null
    /**
     * Parts of the writing area the page has covered (its menus, a
     * selection and its buttons, a panel over the note), in the same css
     * pixels: a pen landing there is the page's, as if this layer were not
     * there (ChatteringInk.setHoles, design/99).
     */
    var holes: List<RectF> = emptyList()
    var lastStylusMs = 0L
        private set

    private val density = resources.displayMetrics.density
    /**
     * One css pixel of the page, in this view's pixels: the page's own
     * devicePixelRatio (setPixelRatio), which is the screen's density only
     * while the WebView is not zoomed. Region and lines both use it.
     */
    var cssPx = density
    private var widthCss = 2.3f
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        color = Color.BLACK
        isDither = false
    }

    // The stroke being drawn, in this view's pixels.
    private var xs = FloatArray(1024)
    private var ys = FloatArray(1024)
    private var ps = FloatArray(1024)
    private var ts = LongArray(1024)
    private var inclinations = IntArray(1024)
    private var azimuths = IntArray(1024)
    private var readsTilt = false
    private var readsOrientation = false
    private var pressureResponse = 1f
    private var depth = 1f
    private var useCurve = false
    private val forceX = floatArrayOf(0f, .06f, .32f, .7f, 1f)
    private val forceY = floatArrayOf(0f, .035f, .43f, .90f, 1f)
    private val tangents = FloatArray(5)

    // Match ink-format.js. Precompute the four cubic pieces' slopes off
    // the input path. Three zeroes select the legacy handwriting curve.
    fun setForceProfile(light: Float, normal: Float, firm: Float, darkness: Float) {
        depth = darkness.coerceIn(0f, 2f)
        useCurve = light >= .001f && normal-light >= .01999f && firm-normal >= .01999f && firm <= .995f
        if (!useCurve) return
        forceX[1] = light; forceX[2] = normal; forceX[3] = firm
        var prev = 0f
        for (i in 0..3) {
            val slope = (forceY[i+1]-forceY[i])/(forceX[i+1]-forceX[i])
            tangents[i] = if (i == 0) slope else 2f/(1f/prev + 1f/slope)
            prev = slope
        }
        tangents[4] = prev
    }
    private fun dynamics(p: Float, gain: Float): Float {
        if (gain == 1f) return p
        if (gain < 1f) return .5f + (p-.5f)*gain
        val a = p.pow(gain)
        return a / (a + (1f-p).pow(gain))
    }
    private fun mappedForce(raw: Float): Float {
        val q = raw.coerceIn(0f,1f)
        val i = when { q < forceX[1] -> 0; q < forceX[2] -> 1; q < forceX[3] -> 2; else -> 3 }
        val h = forceX[i+1]-forceX[i]
        val t = (q-forceX[i])/h
        val u = 1f-t
        return (forceY[i]+(forceY[i+1]-forceY[i])*t*t*(3f-2f*t)+h*t*u*(u*tangents[i]-t*tangents[i+1])).coerceIn(0f,1f)
    }
    private var tiltResponse = 1f
    fun setBrush(pressure: Float, tilt: Float) {
        pressureResponse = pressure.coerceIn(.2f, 2f)
        tiltResponse = tilt.coerceIn(0f, 2f)
    }
    private var rs = FloatArray(1024)
    private var n = 0
    private var t0 = 0L
    private var drawing = false
    private var stylusId = MotionEvent.INVALID_POINTER_ID
    private var pSmooth = -1f
    private val minDist2 = 0.6f * 0.6f // a sample under 0.6 px from the last adds nothing

    // Lines drawn on this view (when there is no panel overlay), kept until the wipe.
    private val segX0 = ArrayList<Float>(4096)
    private val segY0 = ArrayList<Float>(4096)
    private val segX1 = ArrayList<Float>(4096)
    private val segY1 = ArrayList<Float>(4096)
    private val segW = ArrayList<Float>(4096)

    // The panel overlay: its handle, and the screen rectangle and rotation it
    // was made for (the clip is fixed at creation: rebuilt when they change).
    private var nib = 0L
    private var nibL = 0; private var nibT = 0; private var nibR = 0; private var nibB = 0; private var nibRot = -1
    private var nibFailed = false
    private var nibDirty = false
    private val at = IntArray(2)
    private var ox = 0f
    private var oy = 0f
    private var bx = FloatArray(64)
    private var by = FloatArray(64)
    private var br = FloatArray(64)

    private val wipe = Runnable { wipeNow() }

    // A pen that lifts and lands again within JOIN_MS, within JOIN_DP, never
    // left (light pressure makes the digitiser flicker): the line goes on.
    private var pendingUp = false
    private var pendingErase = false
    private var upAt = 0L
    private val send = Runnable { sendPending() }

    /**
     * This pen's typical pressure, which counts as 0.5: the AINOTE's reports
     * about 0.1 for ordinary writing. The page learns it and tells this view
     * (setPressureTypical); until then it is learned here from each line.
     */
    var typicalP = 0f

    /**
     * The pen in hand (the page's setPen, design/99): its width curve, its
     * tone on the e-ink overlay (sixteenths of the pixels, + 256 for a
     * pencil's grain; -1 no live line), and its colour where this view draws.
     */
    private var penId = "ballpoint"
    private var strokePen = "ballpoint"
    private var tone = 0
    private var strokeTone = 0
    private var lead = false
    private var absolutePressure = false
    private var flow = 1f
    private var flex = 1f
    private var nibAngle = 0f
    private var load = 1f
    private var zoom = 1f
    private var distance = 0f
    private var speed = .4f
    private var tones = IntArray(1024)
    private var batchTones = IntArray(64)
    private val segColors = ArrayList<Int>(4096)
    private var strokeColor = Color.BLACK
    fun setMaterial(flow: Float, flex: Float, angle: Float, load: Float, zoom: Float) {
        this.flow = flow.coerceIn(.1f,1.5f)
        this.flex = flex.coerceIn(0f,2f)
        nibAngle = angle.coerceIn(-90f,90f) * PI.toFloat() / 180f
        this.load = load.coerceIn(.1f,1f)
        this.zoom = zoom.coerceIn(.02f,50f)
    }
    fun setPen(id: String, tone: Int, argb: Int) {
        penId = id
        this.tone = tone
        paint.color = argb
    }
    // The direction of travel, low-passed (a flat nib's width follows it).
    private var dirX = 1f
    private var dirY = 0f

    init {
        setBackgroundColor(Color.TRANSPARENT)
        isClickable = false
        isFocusable = false
        visibility = GONE
    }

    fun isDrawing() = drawing

    /** Is the panel's own overlay drawing the line (diagnostics). */
    fun fastNib() = nib != 0L

    /** Is this point (overlay pixels) where the page lets the pen write? */
    fun inRegion(x: Float, y: Float): Boolean {
        val r = region ?: return holes.none { x / cssPx in it.left..it.right && y / cssPx in it.top..it.bottom }
        val cx = x / cssPx
        val cy = y / cssPx
        if (holes.any { cx >= it.left && cx <= it.right && cy >= it.top && cy <= it.bottom }) return false
        return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom
    }

    /** The page's line width, in css pixels, so the live line matches it. */
    fun setWidthCss(w: Float) {
        if (w > 0f && w < 400f) widthCss = w
    }

    fun markStylus() {
        lastStylusMs = SystemClock.uptimeMillis()
    }

    /** The page has painted the last line: wipe this copy once the pen rests. */
    fun strokeDrawn() {
        removeCallbacks(wipe)
        if (!drawing) postDelayed(wipe, WIPE_MS)
    }

    /** Everything this layer shows goes, now (a finger scrolls, the page changes). */
    fun wipeNow() {
        removeCallbacks(wipe)
        if (drawing || pendingUp) return
        if (nib != 0L && nibDirty) EbcNib.clear(nib)
        nibDirty = false
        if (segW.isNotEmpty()) {
            segX0.clear(); segY0.clear(); segX1.clear(); segY1.clear(); segW.clear(); segColors.clear()
            invalidate()
        }
    }

    fun clearLive() = wipeNow()

    /** Off: the overlay is cleared and handed back (focus lost, page gone). */
    fun clearAll() {
        if (pendingUp) sendPending()
        if (drawing) cancelPreview()
        previewGen++
        previewInFlight = false
        drawing = false
        stylusId = MotionEvent.INVALID_POINTER_ID
        n = 0
        wipeNow()
        stopNib()
    }

    /** Called by the host once the in-flight preview JS call completes. */
    fun onPreviewDone(gen: Int) {
        if (gen != previewGen) return
        previewInFlight = false
        if (lineSession != 0 && lineSession == previewSession && n > sentPoints && (drawing || pendingUp)) {
            preview(force = !drawing)
        }
    }

    fun stopNib() {
        val h = nib
        nib = 0L
        nibRot = -1
        nibDirty = false
        if (h != 0L) EbcNib.destroy(h)
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if ((w != oldw || h != oldh) && !drawing && !pendingUp) {
            wipeNow()
            stopNib()
        }
    }

    override fun onVisibilityChanged(changedView: View, visibility: Int) {
        super.onVisibilityChanged(changedView, visibility)
        if (visibility != VISIBLE) stopNib()
    }

    override fun onDetachedFromWindow() {
        stopNib()
        super.onDetachedFromWindow()
    }

    override fun dispatchTouchEvent(event: MotionEvent) = false

    override fun onHoverEvent(event: MotionEvent): Boolean {
        if (isStylusTool(event.getToolType(event.actionIndex))) markStylus()
        return false
    }

    // The overlay for the writing area as it is now on screen. Checked on
    // every pen-down: the window moves without telling a view.
    @Suppress("DEPRECATION")
    private fun syncNib() {
        getLocationOnScreen(at)
        ox = at[0].toFloat()
        oy = at[1].toFloat()
        if (nibFailed || !EbcNib.loaded) return
        val r = region
        val l = at[0] + (if (r != null) max(0f, r.left * cssPx) else 0f).roundToInt()
        val t = at[1] + (if (r != null) max(0f, r.top * cssPx) else 0f).roundToInt()
        val rr = at[0] + (if (r != null) min(width.toFloat(), r.right * cssPx) else width.toFloat()).roundToInt()
        val b = at[1] + (if (r != null) min(height.toFloat(), r.bottom * cssPx) else height.toFloat()).roundToInt()
        val rot = (context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).defaultDisplay.rotation
        if (nib != 0L && l == nibL && t == nibT && rr == nibR && b == nibB && rot == nibRot) return
        stopNib()
        if (rr <= l || b <= t) return
        val h = try { EbcNib.create(l, t, rr, b, rot) } catch (e: Throwable) { 0L }
        if (h == 0L) { nibFailed = true; return }
        nib = h; nibL = l; nibT = t; nibR = rr; nibB = b; nibRot = rot
    }

    fun feed(event: MotionEvent): Boolean {
        val stylusIndex = indexOfStylus(event)
        if (stylusIndex >= 0) markStylus()
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                if (stylusIndex < 0 || drawing) return drawing
                val x0 = event.getX(stylusIndex)
                val y0 = event.getY(stylusIndex)
                if (pendingUp && n > 0 && event.eventTime - upAt < JOIN_MS &&
                    Math.hypot((x0 - xs[n - 1]).toDouble(), (y0 - ys[n - 1]).toDouble()) < JOIN_DP * density) {
                    removeCallbacks(send)
                    pendingUp = false
                    stylusId = event.getPointerId(stylusIndex)
                    drawing = true
                    onStrokeStart?.invoke()
                    val from = n - 1
                    add(x0, y0, event.getPressure(stylusIndex), event.eventTime, event, stylusIndex)
                    draw(from, pendingErase)
                    preview()
                    if (lineSession == 0) emitCursor(x0, y0, "down", pendingErase, event.eventTime, force = true)
                    return true
                }
                if (pendingUp) sendPending()
                if (!inRegion(x0, y0)) return false
                onStrokeStart?.invoke()
                removeCallbacks(wipe)
                syncNib()
                stylusId = event.getPointerId(stylusIndex)
                drawing = true
                n = 0
                pSmooth = -1f
                strokePen = penId
                strokeColor = paint.color
                distance = 0f; speed = .4f
                absolutePressure = useCurve || strokePen !in calibrated
                lead = strokePen in softness || strokePen == "pencil" || strokePen == "charcoal" || strokePen == "coloured"
                val device = event.device
                readsTilt = device?.getMotionRange(MotionEvent.AXIS_TILT, event.source) != null
                readsOrientation = device?.getMotionRange(MotionEvent.AXIS_ORIENTATION, event.source) != null
                strokeTone = tone
                t0 = event.eventTime
                val erasing = erase || event.getToolType(stylusIndex) == MotionEvent.TOOL_TYPE_ERASER
                // The eraser's work is the page's; lines still shown here go first.
                if (erasing && nibDirty) { EbcNib.clear(nib); nibDirty = false }
                add(event.getX(stylusIndex), event.getY(stylusIndex), event.getPressure(stylusIndex), event.eventTime, event, stylusIndex)
                draw(0, erasing)
                lineSession = if (erasing || strokePen == "lasso") 0 else previewSession
                sentPoints = 0
                previewGen++
                previewInFlight = false
                preview()
                if (lineSession == 0) emitCursor(x0, y0, "down", erasing, event.eventTime, force = true)
                return true
            }
            MotionEvent.ACTION_MOVE -> {
                if (!drawing) return false
                val index = event.findPointerIndex(stylusId)
                if (index < 0) return true
                val from = max(0, n - 1)
                for (h in 0 until event.historySize) {
                    add(event.getHistoricalX(index, h), event.getHistoricalY(index, h), event.getHistoricalPressure(index, h), event.getHistoricalEventTime(h), event, index, h)
                }
                val mx = event.getX(index)
                val my = event.getY(index)
                val erasing = erase || event.getToolType(index) == MotionEvent.TOOL_TYPE_ERASER
                add(mx, my, event.getPressure(index), event.eventTime, event, index)
                draw(from, erasing)
                preview()
                if (lineSession == 0) emitCursor(mx, my, "down", erasing, event.eventTime)
                return true
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP, MotionEvent.ACTION_CANCEL -> {
                val upId = event.getPointerId(event.actionIndex)
                if (!drawing || (event.actionMasked != MotionEvent.ACTION_CANCEL && upId != stylusId)) {
                    return drawing
                }
                val index = event.findPointerIndex(stylusId)
                val erasing = erase || (index >= 0 && event.getToolType(index) == MotionEvent.TOOL_TYPE_ERASER)
                if (index >= 0) {
                    val from = max(0, n - 1)
                    add(event.getX(index), event.getY(index), event.getPressure(index), event.eventTime, event, index)
                    draw(from, erasing)
                }
                drawing = false
                stylusId = MotionEvent.INVALID_POINTER_ID
                if (event.actionMasked == MotionEvent.ACTION_CANCEL) {
                    cancelPreview()
                    emitCursor(0f, 0f, "off", false, event.eventTime, force = true)
                    n = 0; wipeNow(); return true
                }
                preview(force = true) // other screens need not wait for JOIN_MS
                emitCursor(0f, 0f, "off", false, event.eventTime, force = true)
                // Held a moment: the pen landing again right here is the same line.
                pendingUp = true
                pendingErase = erasing
                upAt = event.eventTime
                removeCallbacks(send)
                postDelayed(send, JOIN_MS)
                return true
            }
        }
        return drawing
    }

    // First contact immediately, then at most one small batch per MOTION_MS AND at
    // most one evaluateJavascript call in flight so WebView never builds a FIFO
    // IPC backlog on slower ARM CPUs. Draw on the panel FIRST. No synchronous
    // calls into the WebView, no locale formatter on the move path. One
    // overlapping sample lets the receiver draw each batch independently.
    // Units: 1/10 CSS px, 1/100 p.
    private fun preview(force: Boolean = false) {
        if (lineSession == 0 || lineSession != previewSession || n <= sentPoints) return
        val cb = onPreview ?: return
        val now = SystemClock.uptimeMillis()
        if (previewInFlight && now - previewAt > 1500L) {
            previewInFlight = false
            previewGen++
        }
        if (previewInFlight) return
        // A pause just short of the next batch must not leave the tip behind
        // until the pen moves again. Keep one deadline, not one per sample.
        val wait = MOTION_MS - (now - previewAt)
        if (!force && sentPoints > 0 && wait > 0) {
            if (!previewScheduled) previewScheduled = postDelayed(flushPreview, wait)
            return
        }
        cancelPreviewTimer()
        val first = max(max(0, sentPoints - 1), n - 128)
        val buf = StringBuilder((n - first) * 16)
        for (i in first until n) {
            if (i > first) buf.append(',')
            buf.append((xs[i] * 10 / cssPx).roundToInt()).append(',')
                .append((ys[i] * 10 / cssPx).roundToInt()).append(',')
                .append((ps[i].coerceIn(0f, 1f) * 100).roundToInt())
        }
        val start = sentPoints == 0
        sentPoints = n
        previewAt = now
        previewInFlight = true
        cb.invoke(previewGen, lineSession, start, buf.toString(), inclinations[n-1], azimuths[n-1])
    }

    private fun emitCursor(x: Float, y: Float, state: String, erasing: Boolean, time: Long, force: Boolean = false) {
        if (!cursorActive) return
        val cb = onCursor ?: return
        if (!force && time - cursorAt < MOTION_MS) return
        cursorAt = time
        if (state == "off") { cb(0, 0, "off", false); return }
        cb((x * 10f / cssPx).roundToInt(), (y * 10f / cssPx).roundToInt(), state, erasing)
    }

    private fun cancelPreviewTimer() {
        if (previewScheduled) removeCallbacks(flushPreview)
        previewScheduled = false
    }

    private fun cancelPreview() {
        cancelPreviewTimer()
        val sess = lineSession
        val had = sentPoints > 0
        lineSession = 0
        previewGen++
        previewInFlight = false
        if (sess != 0 && had) onPreview?.invoke(previewGen, sess, false, "", -1, -1)
    }

    private fun sendPending() {
        removeCallbacks(send)
        if (!pendingUp) return
        cancelPreviewTimer()
        pendingUp = false
        lineSession = 0
        previewGen++
        previewInFlight = false
        learn()
        val packed = pack()
        n = 0
        if (packed.isNotEmpty()) listener?.onStroke(packed, pendingErase, strokePen)
    }

    private fun learn() {
        if (n < 3 || strokePen == "lasso" || absolutePressure) return
        val list = ps.copyOf(n).filter { it > 0f && it != 0.5f }.sorted()
        if (list.size < 3) return
        val med = list[list.size / 2]
        typicalP = max(0.02f, if (typicalP > 0f) typicalP * 0.8f + med * 0.2f else med)
    }

    private fun indexOfStylus(event: MotionEvent): Int {
        for (i in 0 until event.pointerCount) {
            if (!isStylusTool(event.getToolType(i))) continue
            if (event.getTouchMajor(i) > 36f * density) continue
            return i
        }
        return -1
    }

    // Long strokes grow the buffers instead of being cut short.
    private fun add(x: Float, y: Float, p: Float, t: Long, event: MotionEvent, index: Int, history: Int = -1) {
        if (n > 0) {
            val dx = x - xs[n - 1]
            val dy = y - ys[n - 1]
            if (dx * dx + dy * dy < minDist2) {
                // ACTION_UP usually reports zero at the last contact point.
                if (p > 0f) ps[n - 1] = p
                return
            }
        }
        if (n >= xs.size) {
            if (xs.size >= 65536) return
            xs = xs.copyOf(xs.size * 2); ys = ys.copyOf(ys.size * 2)
            ps = ps.copyOf(ps.size * 2); ts = ts.copyOf(ts.size * 2); rs = rs.copyOf(rs.size * 2)
            inclinations = inclinations.copyOf(xs.size); azimuths = azimuths.copyOf(xs.size)
            tones = tones.copyOf(xs.size)
        }
        if (n > 0) {
            val dx = x - xs[n - 1]
            val dy = y - ys[n - 1]
            val len = Math.hypot(dx.toDouble(), dy.toDouble()).toFloat()
            val step = len / (cssPx * zoom)
            distance += step
            val dt = t - ts[n-1]
            if (dt > 0) speed += .3f * (min(5f, step / dt) - speed)
            if (len > 1e-3f) {
                if (n == 1) { dirX = dx / len; dirY = dy / len } else { dirX = dirX * 0.6f + dx / len * 0.4f; dirY = dirY * 0.6f + dy / len * 0.4f }
            }
        } else { dirX = 1f; dirY = 0f }
        fun degrees(axis: Int): Int {
            val rad = if (history < 0) event.getAxisValue(axis, index) else event.getHistoricalAxisValue(axis, index, history)
            return if (rad.isFinite()) Math.toDegrees(rad.toDouble()).roundToInt() else 0
        }
        inclinations[n] = if (readsTilt) degrees(MotionEvent.AXIS_TILT).coerceIn(0, 90) else -1
        // Android: clockwise from up. Our coordinate system: clockwise from right.
        azimuths[n] = if (readsOrientation) (degrees(MotionEvent.AXIS_ORIENTATION) + 270) % 360 else -1
        xs[n] = x; ys[n] = y; ps[n] = p; ts[n] = t; rs[n] = radius(p, atan2(dirY, dirX))
        n++
    }

    // Radius in screen pixels for this pressure and direction: the pen's own
    // curve (ink-format.js PENS, factor) on a low-passed pressure.
    private fun radius(p: Float, angle: Float): Float {
        pSmooth = if (pSmooth < 0f) p else pSmooth + (p - pSmooth) * 0.35f
        tones[n] = strokeTone
        if (lead) {
            // Same absolute force response and projected contact as ink-format.js.
            // Moving the pencil flat should not recalibrate the next stroke.
            val raw = pSmooth.coerceIn(0f,1f)
            val pressure = (if (useCurve) mappedForce(raw) else raw / (.4f + .6f * raw)).pow(1f / pressureResponse)
            val side = ((inclinations[n] - 8) / 65f).coerceIn(0f,1f)
            val spread = side * side * (3f - 2f * side) * tiltResponse
            val gain = tiltGain(strokePen) * spread
            val cross = if (azimuths[n] < 0) .8f else sin(azimuths[n] * PI.toFloat() / 180f - angle)
            val major = 1f + gain * 1.85f
            val minor = 1f + gain * .32f
            val projected = kotlin.math.sqrt(minor*minor + (major*major - minor*minor)*cross*cross)
            val response = if (useCurve) dynamics(pressure,flex) else (.5f + (pressure-.5f)*flex).coerceIn(0f,1f)
            val point = penFactor(strokePen, response, angle) * if (useCurve) (.19f + .75f * kotlin.math.sqrt(response)) else (.39f + .55f * response)
            val dark = dynamics(pressure,depth)
            val density = if (useCurve) dark else .07f + .93f*dark
            tones[n] = pigment(density * (1f - .29f * min(1f, spread)) * 1.28f)
            return max(if (useCurve) .5f else .75f, widthCss * cssPx * .5f * point * projected)
        }
        val t = if (typicalP > 0f) typicalP else 0.5f
        val q = when {
            useCurve -> mappedForce(pSmooth)
            absolutePressure -> pSmooth / (.4f + .6f * pSmooth)
            else -> (0.5f * pSmooth / t).coerceIn(0.03f, 1f)
        }
        if (strokePen == "lasso") return 1.6f * cssPx
        val shade = if (inclinations[n] > 0) tiltGain(strokePen) * tiltResponse * (inclinations[n] / 90f).pow(1.6f) else 0f
        val force = if (pressureResponse == 1f) q else q.pow(1f / pressureResponse)
        val pressure = dynamics(force, depth)
        val response = if (useCurve) dynamics(force,flex) else (.5f + (force - .5f) * flex).coerceIn(0f,1f)
        val a = angle - nibAngle
        var factor = penFactor(strokePen,response,a)
        if (strokePen in chisels && azimuths[n]>=0 && inclinations[n]>8) {
            val turn = min(1f,(inclinations[n]-8)/32f) * min(1f,tiltResponse)
            val reference = if (strokePen=="highlighter" || strokePen=="flat") 2*DIAG else DIAG
            factor += turn * (penFactor(strokePen,response,a + reference - azimuths[n]*PI.toFloat()/180f) - factor)
        }
        val slow = 1f/(1f+speed*2.6f)
        val density = when (strokePen) {
            "ballpoint" -> .34f+.56f*pressure+.26f*slow
            "fountain" -> .46f+.38f*pressure+.34f*slow
            "gel" -> .83f+.14f*pressure+.06f*slow
            "comic" -> .72f+.38f*pressure
            "wash" -> (.4f+.55f*pressure+.35f*slow)*load
            "brush", "flat", "dry", "round" -> (.44f+.65f*pressure+.12f*slow)*(.12f+.88f*load/(1f+distance/(240f+1300f*load)))
            "pastel", "crayon" -> if (useCurve) pressure * (1f-.18f*(inclinations[n]/70f).coerceIn(0f,1f)) else .2f+.84f*pressure
            else -> 1f
        }
        tones[n] = pigment(density)
        return max(.75f, widthCss*cssPx*.5f*factor*(1f+shade))
    }

    private fun pigment(density: Float): Int {
        if (strokeTone < 0) return strokeTone
        val base = if (strokeTone == 0) 16 else strokeTone and 255
        // Fractional grain coverage: the old minimum was 2/16, so several
        // distinct light pressures all looked identical on the panel.
        if (useCurve && strokeTone and 0x100 != 0) {
            return 0x1100 or (base * 16 * (density * flow).coerceIn(0f,1f)).roundToInt().coerceIn(1,255)
        }
        val value = (base * (density * flow).coerceIn(0f,1f)).roundToInt().coerceIn(2,16)
        return (strokeTone and 0x100) or value
    }

    // Draw points [from, n) joined to the point before them: on the panel
    // overlay as one polyline and one update, or on this view.
    private fun draw(from: Int, erasing: Boolean) {
        if (erasing || n == 0 || strokeTone < 0) return
        val count = n - from
        if (count <= 0) return
        if (nib != 0L) {
            if (bx.size < count) { bx = FloatArray(count * 2); by = FloatArray(count * 2); br = FloatArray(count * 2) }
            if (batchTones.size < count) batchTones = IntArray(count*2)
            var constant = true
            for (k in 0 until count) {
                val i = from + k
                bx[k] = ox + xs[i]; by[k] = oy + ys[i]; br[k] = rs[i]
                batchTones[k] = tones[i]
                if (tones[i] != tones[from]) constant = false
            }
            // All historical samples, still just one panel update per event.
            val t = if (from == 0 && (strokeTone and 0xa00) != 0) strokeTone or 0x400 else tones[from]
            val rc = when {
                !constant -> EbcNib.polylineMaterial(nib,bx,by,br,count,batchTones)
                t == 0 || t == 16 -> EbcNib.polyline(nib,bx,by,br,count,false)
                else -> EbcNib.polylineTone(nib,bx,by,br,count,t)
            }
            if (rc == 0) { nibDirty = true; return }
            stopNib(); nibFailed = true // a refused update: this layer draws from now on
        }
        if (count == 1 && from == 0) seg(xs[0], ys[0], xs[0], ys[0], rs[0] * 2f, 0)
        for (i in max(1, from + 1) until n) seg(xs[i - 1], ys[i - 1], xs[i], ys[i], rs[i - 1] + rs[i], i)
        invalidate()
    }

    private fun seg(x0: Float, y0: Float, x1: Float, y1: Float, w: Float, i: Int) {
        val base = if (strokeTone == 0) 16 else strokeTone and 255
        val divisor = if (tones[i] and 0x1000 != 0) base*16 else base
        val alpha = if (divisor == 0) Color.alpha(strokeColor) else (Color.alpha(strokeColor) * (tones[i] and 255) / divisor).coerceAtMost(255)
        segColors.add((strokeColor and 0xffffff) or (alpha shl 24))
        segX0.add(x0); segY0.add(y0); segX1.add(x1); segY1.add(y1); segW.add(w)
    }

    /** "x,y,pressure,ms …": css pixels, pressure 0–1, ms since the pen went down. */
    private fun pack(): String {
        if (n < 1) return ""
        val d = cssPx
        val out = StringBuilder(n * 20)
        for (i in 0 until n) {
            if (i > 0) out.append(' ')
            // This runs on the input thread, sometimes inside the next DOWN.
            // Keep the decimal wire format without a Formatter per sample.
            out.appendFixed((xs[i] * 10 / d).roundToInt(), 10).append(',')
            out.appendFixed((ys[i] * 10 / d).roundToInt(), 10).append(',')
            out.appendFixed((ps[i].coerceIn(0f, 1f) * 1000).roundToInt(), 1000).append(',')
            out.append(ts[i] - t0)
            if (readsTilt || readsOrientation) out.append(',').append(inclinations[i]).append(',').append(azimuths[i])
        }
        return out.toString()
    }

    private fun StringBuilder.appendFixed(value: Int, scale: Int): StringBuilder {
        if (value < 0) append('-')
        val n = abs(value)
        append(n / scale).append('.')
        if (scale == 1000 && n % scale < 100) append('0')
        if (scale >= 100 && n % scale < 10) append('0')
        return append(n % scale)
    }

    override fun onDraw(canvas: Canvas) {
        val color = paint.color
        for (i in segW.indices) {
            paint.color = segColors[i]
            paint.strokeWidth = segW[i]
            canvas.drawLine(segX0[i], segY0[i], segX1[i], segY1[i], paint)
        }
        paint.color = color
    }

    companion object {
        private const val DIAG = (PI / 4).toFloat()

        private val calibrated = setOf("ballpoint","gel","fineliner","technical","highlighter","marker","translucent")
        private val chisels = setOf("calligraphy","fountain","flat","highlighter")
        private val softness = mapOf("graphite-4h" to 0f, "graphite-2h" to .15f, "graphite-hb" to .32f,
            "graphite-2b" to .48f, "graphite-4b" to .66f, "graphite-6b" to .83f, "graphite-8b" to 1f)
        private fun tiltGain(pen: String) = when (pen) {
            "pencil" -> 1.6f
            "charcoal" -> 1.35f
            "coloured" -> 1.8f
            "crayon" -> .45f
            "pastel" -> .9f
            else -> softness[pen]?.let { 1.4f + it } ?: 0f
        }
        /** The pens' width curves: the same as ink-format.js PENS (change both). */
        fun penFactor(pen: String, q: Float, a: Float): Float = when (pen) {
            in softness -> (.48f + .78f*q) * (.8f + .5f*softness.getValue(pen))
            "gel" -> .8f + .35f*q
            "technical" -> 1f
            "fountain" -> (.5f + .6f*abs(sin(a-DIAG))) * (.65f+.7f*q)
            "charcoal" -> .4f + q
            "coloured" -> .55f + .68f*q
            "crayon" -> .88f + .23f*q
            "pastel" -> .65f + .52f*q
            "comic" -> .07f + 1.5f*q*q
            "flat" -> (.22f+.85f*abs(cos(a))) * (.55f+.72f*q)
            "round" -> .22f + 1.12f*kotlin.math.sqrt(q)
            "dry" -> .24f + 1.1f*q
            "wash" -> .6f + .72f*q
            "translucent" -> .9f + .15f*q
            "fineliner" -> 0.9f + 0.2f * q
            "pencil" -> 0.7f + 0.5f * q
            "brush" -> 0.1f + 1.45f * q.pow(1.35f)
            "calligraphy" -> (0.16f + 0.84f * abs(sin(a - DIAG))) * (0.8f + 0.4f * q)
            "marker" -> 0.9f + 0.15f * q
            "highlighter" -> 0.42f + 0.58f * abs(cos(a))
            else -> 0.4f + 0.9f * sin(q * PI.toFloat() / 2f)
        }

        /** How long the pen rests before this copy goes and the page's shows alone. */
        const val WIPE_MS = 450L
        // Up to 125 Hz for a watching display, never ahead of its WebView bridge.
        const val MOTION_MS = 8L
        const val JOIN_MS = 40L
        const val JOIN_DP = 12f

        fun isStylusTool(tool: Int) =
            tool == MotionEvent.TOOL_TYPE_STYLUS || tool == MotionEvent.TOOL_TYPE_ERASER
    }
}
