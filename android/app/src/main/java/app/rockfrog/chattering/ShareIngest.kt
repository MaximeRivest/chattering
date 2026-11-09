package app.rockfrog.chattering

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.util.Base64
import org.json.JSONObject
import java.io.InputStream

/**
 * Something shared to Chattering from another app (Android's Share sheet,
 * design/111): a link or some text, or a file (a PDF). It waits here until
 * the page takes it (takeShared), so a share that starts the app works as
 * well as one that reaches it already open; the page then saves it to the
 * person's reading list. A file's bytes go to the page in pieces it asks
 * for (base64), read from the sharing app's content URI, which this
 * activity may read while it lives.
 */
class ShareIngest(private val context: Context) {
    @Volatile private var pending: JSONObject? = null
    private var uri: Uri? = null
    private var stream: InputStream? = null
    private var position = 0L

    /** Keeps what the intent shares; false if it shares nothing. */
    fun take(intent: Intent?): Boolean {
        if (intent?.action != Intent.ACTION_SEND) return false
        val o = JSONObject()
        intent.getStringExtra(Intent.EXTRA_TEXT)?.let { o.put("text", it.take(8000)) }
        intent.getStringExtra(Intent.EXTRA_SUBJECT)?.let { o.put("subject", it.take(400)) }
        val shared: Uri? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            else @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM)
        closeStream()
        uri = shared
        if (shared != null) {
            val f = JSONObject()
            f.put("name", ImageIngest.displayName(context, shared) ?: "shared.pdf")
            f.put("type", context.contentResolver.getType(shared) ?: intent.type ?: "")
            f.put("size", sizeOf(shared))
            o.put("file", f)
        }
        if (o.length() == 0) return false
        pending = o
        return true
    }

    /** What was shared, once (JSON), or "". */
    fun takeShared(): String { val p = pending ?: return ""; pending = null; return p.toString() }

    /** Up to [length] bytes of the shared file from [offset], as base64; "" at its end or on failure. */
    @Synchronized
    fun chunk(offset: Long, length: Int): String {
        val u = uri ?: return ""
        return try {
            if (stream == null || offset != position) {
                closeStream()
                stream = context.contentResolver.openInputStream(u) ?: return ""
                var skipped = 0L
                while (skipped < offset) { val n = stream!!.skip(offset - skipped); if (n <= 0) break; skipped += n }
                position = skipped
            }
            val buf = ByteArray(length.coerceIn(1, 4 * 1024 * 1024))
            var got = 0
            while (got < buf.size) { val n = stream!!.read(buf, got, buf.size - got); if (n < 0) break; got += n }
            position += got
            if (got == 0) "" else Base64.encodeToString(buf, 0, got, Base64.NO_WRAP)
        } catch (_: Exception) { closeStream(); "" }
    }

    /** The page has the file: let it go. */
    @Synchronized
    fun release() { closeStream(); uri = null }

    private fun closeStream() { try { stream?.close() } catch (_: Exception) {}; stream = null; position = 0L }

    private fun sizeOf(u: Uri): Long = try {
        context.contentResolver.query(u, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c -> if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else -1L } ?: -1L
    } catch (_: Exception) { -1L }
}
