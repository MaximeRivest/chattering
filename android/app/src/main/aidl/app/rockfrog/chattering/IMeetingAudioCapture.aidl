package app.rockfrog.chattering;

import android.os.ParcelFileDescriptor;

interface IMeetingAudioCapture {
    /** JSON status snapshot: uid, audioMode, callKind, sourceApp, recording, micPeak, sysPeak, lastError. */
    String getStatus() = 1;

    /**
     * Start capturing 16 kHz mono 16-bit LE PCM streams into the supplied pipes.
     * mode: "cellular" (VOICE_UPLINK + VOICE_DOWNLINK w/ VOICE_CALL fallback),
     *       "voip"     (MIC + AudioPolicy LOOP_BACK|RENDER for VoIP/Media),
     *       "room"     (MIC only).
     * Returns JSON {"ok":true,...} or {"ok":false,"error":"..."}.
     */
    String startCapture(String mode, in ParcelFileDescriptor micWrite, in ParcelFileDescriptor sysWrite) = 2;

    /** Stop active AudioRecords, unregister AudioPolicy, close pipes. */
    void stopCapture() = 3;

    /** Required by Shizuku UserService protocol for clean teardown. */
    void destroy() = 16777114;
}
