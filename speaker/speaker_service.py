"""Chattering's voice-print & meeting diarization service.

A small HTTP server around NVIDIA's TitaNet-large speaker model (NeMo,
CC-BY-4.0) and lazy-loaded NVIDIA Streaming Sortformer diarizer
(`nvidia/diar_streaming_sortformer_4spk-v2.1`):

    POST /embed            raw PCM (16 kHz, mono, 16-bit) -> {secs, embedding, windows}
                           windows: embeddings of 3 s pieces (enrolment: their mean is
                           the print; their agreement says whether the recording was clean)
    POST /check            raw PCM, header X-Voice-Prints: base64 of float32 N×192
                           -> {secs, score, windows: [{start, end, score}]}
                           score: best cosine over the prints, whole utterance;
                           windows: 1 s pieces every 0.5 s (to split an utterance where
                           voices switch), when the audio is longer than 1.5 s
    POST /diarize          raw PCM (16 kHz, mono, 16-bit) ->
                           {secs, method, ms,
                            segments: [{start, end, speaker, overlap}],
                            speakers: [{id, talkSecs, cleanSecs, turnCount,
                                        consistency, sample: {start, end} | null,
                                        embedding: [192 floats] | null}]}
                           Lazy-loads Sortformer on first call and unloads after idle
                           timeout so GPU memory stays free between meetings; falls back
                           to TitaNet sliding-window clustering if Sortformer is disabled
                           or unavailable.
    GET  /health           -> {model, device, dim, diarizer, diarizerLoaded}

Run with the environment that has NeMo (on lambda the Parakeet one):

    CUDA_VISIBLE_DEVICES=1 ~/Projects/parakeet-stream/.venv/bin/python speaker_service.py --port 8079

Measured on an RTX 3090 (design/102, design/117):
  - TitaNet-large: ~0.35 GB VRAM, 6–15 ms per embedding.
  - Streaming Sortformer: ~1.2 GB VRAM while active, ~3.9 s per minute of audio.
"""
import argparse, base64, gc, json, logging, os, shutil, subprocess, sys, tempfile, threading, time, wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
import numpy as np

logging.disable(logging.WARNING)
RATE = 16000
DIM = 192
WIN, HOP, MIN_FOR_WINDOWS = 1.0, 0.5, 1.5
ENROL_WIN = 3.0
SORTFORMER_MODEL = "nvidia/diar_streaming_sortformer_4spk-v2.1"
DIARIZE_CHUNK_SECS = 600.0   # 10 min per Sortformer pass for bounded VRAM on long meetings
DIARIZE_OVERLAP_SECS = 15.0  # stitch speakers across chunks by TitaNet cosine


def pcm_to_float(raw):
    if len(raw) % 2:
        raw = raw[:-1]
    return np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0


def write_wav_s16(path, x):
    pcm = np.clip(x * 32768.0, -32768, 32767).astype('<i2').tobytes()
    with wave.open(path, 'wb') as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(RATE)
        wf.writeframes(pcm)


def pieces(n, win, hop):
    w, h = int(win * RATE), int(hop * RATE)
    if n <= w:
        return [(0, n)]
    starts = list(range(0, n - w + 1, h))
    if starts[-1] + w < n:
        starts.append(n - w)
    return [(s, s + w) for s in starts]


def unit_vec(v):
    n = float(np.linalg.norm(v))
    return (v / n) if n > 1e-12 else v


def subtract_intervals(base, cut_list):
    """Return sub-intervals of `base` [(s, e), ...] not covered by `cut_list`."""
    cur = list(base)
    for cs, ce in cut_list:
        if ce <= cs:
            continue
        nxt = []
        for s, e in cur:
            if ce <= s or cs >= e:
                nxt.append((s, e))
            else:
                if cs > s:
                    nxt.append((s, cs))
                if ce < e:
                    nxt.append((ce, e))
        cur = nxt
    return [(s, e) for s, e in cur if e - s > 0.05]


def merge_same_speaker_spans(spans, max_gap=0.25, min_dur=0.2):
    """Coalesce adjacent spans of the same speaker with tiny pauses."""
    if not spans:
        return []
    by_spk = {}
    for s, e, spk in spans:
        if e - s < 0.05:
            continue
        by_spk.setdefault(spk, []).append((float(s), float(e)))
    out = []
    for spk, segs in by_spk.items():
        segs.sort()
        merged = []
        for s, e in segs:
            if merged and s - merged[-1][1] <= max_gap:
                merged[-1] = (merged[-1][0], max(merged[-1][1], e))
            else:
                merged.append((s, e))
        for s, e in merged:
            if e - s >= min_dur:
                out.append((s, e, spk))
    out.sort(key=lambda t: (t[0], t[1], t[2]))
    return out


class Model:
    def __init__(self, device, enable_diarizer=True, diarizer_idle_secs=600):
        import torch
        from nemo.collections.asr.models import EncDecSpeakerLabelModel
        self.torch = torch
        self.device = device
        self.enable_diarizer = enable_diarizer
        self.diarizer_idle_secs = max(0, int(diarizer_idle_secs))
        self.m = EncDecSpeakerLabelModel.from_pretrained(
            "nvidia/speakerverification_en_titanet_large", map_location=device
        ).eval().to(device)
        self.lock = threading.Lock()
        self.diarizer = None
        self.diarizer_last_used = 0.0
        self.diarizer_error = None
        self.asr_worker_script = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'meeting_asr_worker.py')
        self.asr_python = self._find_asr_python()
        self.asr_probe = None
        self.embed_many([np.zeros(RATE, np.float32)])  # warm
        if self.enable_diarizer and self.diarizer_idle_secs > 0:
            t = threading.Thread(target=self._idle_reaper, daemon=True)
            t.start()

    def _find_asr_python(self):
        candidates = [
            os.environ.get('CHATTERING_MEETING_ASR_PYTHON', ''),
            '/mnt/fast/myvoice/venv/bin/python',
            sys.executable,
        ]
        for c in candidates:
            if c and os.path.isfile(c) and os.access(c, os.X_OK):
                return c
        return sys.executable

    def probe_asr_worker(self):
        if self.asr_probe is not None:
            return self.asr_probe
        if not os.path.isfile(self.asr_worker_script):
            self.asr_probe = {'ok': False, 'asrEnsembleAvailable': False, 'forcedAlignerAvailable': False}
            return self.asr_probe
        try:
            proc = subprocess.run(
                [self.asr_python, self.asr_worker_script, '--mode', 'probe'],
                capture_output=True, text=True, timeout=20,
            )
            lines = [ln.strip() for ln in (proc.stdout or '').splitlines() if ln.strip().startswith('{')]
            self.asr_probe = json.loads(lines[-1]) if lines else {'ok': False, 'asrEnsembleAvailable': False, 'forcedAlignerAvailable': False}
        except Exception as e:
            self.asr_probe = {'ok': False, 'error': str(e), 'asrEnsembleAvailable': False, 'forcedAlignerAvailable': False}
        return self.asr_probe

    def _run_asr_worker_locked(self, mode, payload, timeout=600):
        probe = self.probe_asr_worker()
        if mode == 'asr' and not probe.get('asrEnsembleAvailable'):
            raise RuntimeError('local ASR ensemble models not available on this host')
        if mode == 'align' and not probe.get('forcedAlignerAvailable'):
            raise RuntimeError('local forced aligner model not available on this host')
        # Free Sortformer (~1.2 GB) so GPU 1 has full headroom for Qwen3-ASR / Whisper / ForcedAligner
        self._unload_diarizer_locked()
        if str(self.device).startswith('cuda') and self.torch.cuda.is_available():
            self.torch.cuda.empty_cache()
        tmp_dir = tempfile.mkdtemp(prefix='chattering-asr-')
        try:
            worker_in = {}
            if mode == 'asr':
                clips_out = []
                for idx, clip in enumerate(payload.get('clips') or []):
                    raw = base64.b64decode(clip['pcmBase64'])
                    if len(raw) % 2:
                        raw = raw[:-1]
                    wav_path = os.path.join(tmp_dir, f'clip_{idx}.wav')
                    with wave.open(wav_path, 'wb') as wf:
                        wf.setnchannels(1)
                        wf.setsampwidth(2)
                        wf.setframerate(RATE)
                        wf.writeframes(raw)
                    clips_out.append({
                        'key': str(clip['key']),
                        'wavPath': wav_path,
                        'language': str(clip.get('language') or ''),
                    })
                worker_in = {'clips': clips_out}
            else:
                items_out = []
                for idx, item in enumerate(payload.get('items') or []):
                    raw = base64.b64decode(item['pcmBase64'])
                    if len(raw) % 2:
                        raw = raw[:-1]
                    wav_path = os.path.join(tmp_dir, f'align_{idx}.wav')
                    with wave.open(wav_path, 'wb') as wf:
                        wf.setnchannels(1)
                        wf.setsampwidth(2)
                        wf.setframerate(RATE)
                        wf.writeframes(raw)
                    items_out.append({
                        'key': str(item['key']),
                        'wavPath': wav_path,
                        'text': str(item.get('text') or ''),
                        'language': str(item.get('language') or ''),
                    })
                worker_in = {'items': items_out}

            proc = subprocess.run(
                [self.asr_python, self.asr_worker_script, '--mode', mode],
                input=json.dumps(worker_in, ensure_ascii=False),
                capture_output=True, text=True, timeout=timeout,
            )
            lines = [ln.strip() for ln in (proc.stdout or '').splitlines() if ln.strip().startswith('{')]
            if not lines:
                err_tail = (proc.stderr or proc.stdout or f'exit {proc.returncode}').strip()[-400:]
                raise RuntimeError(f'asr worker ({mode}) failed: {err_tail}')
            res = json.loads(lines[-1])
            if not res.get('ok'):
                raise RuntimeError(res.get('error') or f'asr worker ({mode}) error')
            return res
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    def asr_ensemble(self, payload):
        with self.lock:
            return self._run_asr_worker_locked('asr', payload, timeout=600)

    def align_words(self, payload):
        with self.lock:
            return self._run_asr_worker_locked('align', payload, timeout=180)

    def _idle_reaper(self):
        while True:
            time.sleep(30)
            with self.lock:
                if self.diarizer is not None and (time.monotonic() - self.diarizer_last_used) >= self.diarizer_idle_secs:
                    self._unload_diarizer_locked()

    def _unload_diarizer_locked(self):
        if self.diarizer is None:
            return
        try:
            del self.diarizer
            self.diarizer = None
            gc.collect()
            if str(self.device).startswith('cuda') and self.torch.cuda.is_available():
                self.torch.cuda.empty_cache()
            print('speaker service: unloaded idle Sortformer diarizer', flush=True)
        except Exception as e:
            print(f'speaker service: unload diarizer warn: {e}', flush=True)

    def _get_diarizer_locked(self):
        if not self.enable_diarizer:
            return None
        if self.diarizer is not None:
            self.diarizer_last_used = time.monotonic()
            return self.diarizer
        try:
            t0 = time.time()
            from nemo.collections.asr.models import SortformerEncLabelModel
            d = SortformerEncLabelModel.from_pretrained(
                SORTFORMER_MODEL, map_location=self.device
            ).eval().to(self.device)
            # Low-latency streaming parameters verified in design/102
            if hasattr(d, 'sortformer_modules'):
                d.sortformer_modules.chunk_len = 6
                d.sortformer_modules.chunk_right_context = 7
                d.sortformer_modules.fifo_len = 188
                d.sortformer_modules.spkcache_update_period = 144
            self.diarizer = d
            self.diarizer_last_used = time.monotonic()
            self.diarizer_error = None
            print(f'speaker service: loaded Sortformer on {self.device} in {time.time() - t0:.1f} s', flush=True)
            return self.diarizer
        except Exception as e:
            self.diarizer_error = str(e)
            print(f'speaker service: Sortformer unavailable ({e}); using TitaNet clustering fallback', flush=True)
            return None

    def _embed_many_locked(self, clips, batch_size=32):
        torch = self.torch
        if not clips:
            return np.zeros((0, DIM), np.float32)
        outs = []
        for i in range(0, len(clips), batch_size):
            batch = clips[i:i + batch_size]
            n = max(len(c) for c in batch)
            x = np.zeros((len(batch), n), np.float32)
            lens = []
            for j, c in enumerate(batch):
                x[j, :len(c)] = c
                lens.append(len(c))
            with torch.inference_mode():
                xt = torch.from_numpy(x).to(self.device)
                _, e = self.m.forward(
                    input_signal=xt,
                    input_signal_length=torch.tensor(lens, device=self.device),
                )
                e = torch.nn.functional.normalize(e.float(), dim=1)
                outs.append(e.cpu().numpy())
        return np.concatenate(outs, axis=0)

    def embed_many(self, clips):
        """Unit embeddings of clips of (nearly) one length, one forward pass."""
        with self.lock:
            return self._embed_many_locked(clips)

    def _diarize_sortformer_window_locked(self, diar, x_chunk):
        tmp = tempfile.NamedTemporaryFile(suffix='.wav', delete=False)
        tmp_path = tmp.name
        tmp.close()
        try:
            write_wav_s16(tmp_path, x_chunk)
            with self.torch.inference_mode():
                raw_out = diar.diarize(audio=[tmp_path], batch_size=1, verbose=False)
            raw = raw_out[0] if raw_out else []
            spans = []
            for entry in raw:
                if isinstance(entry, str):
                    parts = entry.strip().split()
                    if len(parts) >= 3:
                        spans.append((float(parts[0]), float(parts[1]), str(parts[2])))
                elif isinstance(entry, (list, tuple)) and len(entry) >= 3:
                    spans.append((float(entry[0]), float(entry[1]), str(entry[2])))
            return spans
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    def _diarize_fallback_locked(self, x, max_speakers=8):
        """Energy-VAD + sliding TitaNet embeddings + agglomerative cosine clustering."""
        frame_len = int(0.1 * RATE)
        n_frames = len(x) // frame_len
        if n_frames == 0:
            return []
        frames = x[:n_frames * frame_len].reshape(n_frames, frame_len)
        rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
        floor = float(np.percentile(rms, 15)) if len(rms) > 5 else 0.002
        thresh = max(0.004, floor * 2.8)
        speech = rms >= thresh

        # Fill short silences <= 0.4 s
        gap = 0
        for i in range(n_frames):
            if speech[i]:
                if 0 < gap <= 4:
                    speech[i - gap:i] = True
                gap = 0
            else:
                gap += 1

        # Extract speech segments
        raw_segs = []
        start = None
        for i in range(n_frames):
            if speech[i] and start is None:
                start = i
            elif not speech[i] and start is not None:
                if (i - start) >= 3:  # >= 0.3 s
                    raw_segs.append((start * 0.1, i * 0.1))
                start = None
        if start is not None and (n_frames - start) >= 3:
            raw_segs.append((start * 0.1, n_frames * 0.1))
        if not raw_segs:
            return []

        # Break long segments into <= 2.5 s windows for speaker change tracking
        sub_segs = []
        for s, e in raw_segs:
            cur = s
            while cur < e - 0.15:
                nxt = min(e, cur + 2.5)
                if e - nxt < 0.7:
                    nxt = e
                sub_segs.append((cur, nxt))
                cur = nxt

        clips = [x[int(s * RATE):int(e * RATE)] for s, e in sub_segs]
        embs = self._embed_many_locked(clips)

        if len(embs) == 1:
            return [(sub_segs[0][0], sub_segs[0][1], 'speaker_0')]

        labels = None
        try:
            from scipy.cluster.hierarchy import fcluster, linkage
            from scipy.spatial.distance import pdist
            dists = pdist(embs, metric='cosine')
            dists = np.nan_to_num(dists, nan=1.0, posinf=1.0, neginf=0.0)
            dists = np.clip(dists, 0.0, 2.0)
            Z = linkage(dists, method='average')
            # Distance 0.56 == cosine similarity 0.44
            raw_labels = fcluster(Z, t=0.56, criterion='distance')
            if len(set(raw_labels)) > max_speakers:
                raw_labels = fcluster(Z, t=max_speakers, criterion='maxclust')
            labels = [f'speaker_{int(c) - 1}' for c in raw_labels]
        except Exception:
            # Pure-numpy greedy clustering fallback
            centroids = []
            labels = []
            for e in embs:
                best_i, best_s = -1, -1.0
                for idx, c in enumerate(centroids):
                    sc = float(np.dot(e, c))
                    if sc > best_s:
                        best_s, best_i = sc, idx
                if best_i >= 0 and best_s >= 0.44:
                    centroids[best_i] = unit_vec(centroids[best_i] + e)
                    labels.append(f'speaker_{best_i}')
                else:
                    centroids.append(e.copy())
                    labels.append(f'speaker_{len(centroids) - 1}')

        spans = [(s, e, spk) for (s, e), spk in zip(sub_segs, labels)]
        return merge_same_speaker_spans(spans, max_gap=0.4, min_dur=0.25)

    def _stitch_chunks_locked(self, x, chunk_results):
        """Map per-chunk speaker labels onto consistent meeting-wide IDs."""
        if len(chunk_results) == 1:
            return chunk_results[0][1]
        global_centroids = {}  # gid -> [unit vectors]
        next_gid = 0
        all_spans = []
        for offset, spans in chunk_results:
            by_local = {}
            for s, e, spk in spans:
                by_local.setdefault(spk, []).append((s + offset, e + offset))
            local_map = {}
            for spk, segs in by_local.items():
                pieces_audio = [x[int(s * RATE):int(e * RATE)] for s, e in segs if e - s >= 0.6]
                if pieces_audio:
                    cat = np.concatenate(pieces_audio)[:45 * RATE]
                    emb = self._embed_many_locked([cat])[0]
                else:
                    emb = None
                best_gid, best_sim = None, -1.0
                if emb is not None:
                    for gid, vecs in global_centroids.items():
                        mean_v = unit_vec(np.mean(vecs, axis=0))
                        sim = float(np.dot(emb, mean_v))
                        if sim > best_sim:
                            best_sim, best_gid = sim, gid
                if best_gid is not None and best_sim >= 0.45:
                    local_map[spk] = best_gid
                    if emb is not None:
                        global_centroids[best_gid].append(emb)
                else:
                    gid = f'speaker_{next_gid}'
                    next_gid += 1
                    local_map[spk] = gid
                    if emb is not None:
                        global_centroids[gid] = [emb]
            for s, e, spk in spans:
                gs, ge = s + offset, e + offset
                # Drop duplicate region inside overlap except from the later chunk after midpoint
                if offset > 0 and ge <= offset + DIARIZE_OVERLAP_SECS / 2:
                    continue
                all_spans.append((gs, ge, local_map[spk]))
        return merge_same_speaker_spans(all_spans, max_gap=0.35, min_dur=0.2)

    def diarize(self, x, max_speakers=8, chunk_secs=DIARIZE_CHUNK_SECS):
        t0 = time.time()
        secs = len(x) / RATE
        if secs < 0.4:
            return {'secs': round(secs, 2), 'method': 'none', 'ms': 0, 'segments': [], 'speakers': []}

        with self.lock:
            diar = self._get_diarizer_locked()
            method = 'titanet-cluster'
            spans = []
            if diar is not None:
                try:
                    method = SORTFORMER_MODEL
                    step = max(60.0, float(chunk_secs))
                    chunk_results = []
                    if secs <= step + 30.0:
                        chunk_results.append((0.0, self._diarize_sortformer_window_locked(diar, x)))
                    else:
                        pos = 0.0
                        while pos < secs - 0.4:
                            end = min(secs, pos + step)
                            chunk_x = x[int(pos * RATE):int(end * RATE)]
                            chunk_results.append((pos, self._diarize_sortformer_window_locked(diar, chunk_x)))
                            if end >= secs:
                                break
                            pos = end - DIARIZE_OVERLAP_SECS
                    spans = self._stitch_chunks_locked(x, chunk_results)
                    self.diarizer_last_used = time.monotonic()
                except Exception as e:
                    print(f'speaker service: Sortformer failed ({e}); falling back to TitaNet clustering', flush=True)
                    method = 'titanet-cluster-fallback'
                    spans = self._diarize_fallback_locked(x, max_speakers=max_speakers)
            else:
                spans = self._diarize_fallback_locked(x, max_speakers=max_speakers)

            spans = merge_same_speaker_spans(spans, max_gap=0.25, min_dur=0.2)
            if not spans:
                return {'secs': round(secs, 2), 'method': method, 'ms': round((time.time() - t0) * 1000), 'segments': [], 'speakers': []}

            # Mark overlapping segments and collect per-speaker clean (non-overlapping) intervals
            by_spk = {}
            for s, e, spk in spans:
                by_spk.setdefault(spk, []).append((s, e))

            segments_out = []
            for s, e, spk in spans:
                ov = any((os_ < e and oe_ > s) for ospk, osegs in by_spk.items() if ospk != spk for os_, oe_ in osegs)
                segments_out.append({
                    'start': round(s, 3),
                    'end': round(e, 3),
                    'speaker': spk,
                    'overlap': ov,
                })

            speakers_out = []
            for spk in sorted(by_spk.keys()):
                segs = by_spk[spk]
                other_segs = [iv for ospk, osegs in by_spk.items() if ospk != spk for iv in osegs]
                clean_ivs = subtract_intervals(segs, other_segs)
                talk_secs = sum(e - s for s, e in segs)
                clean_secs = sum(e - s for s, e in clean_ivs)

                # Use clean non-overlapping intervals for centroid when enough exist, else fall back to all
                source_ivs = clean_ivs if clean_secs >= 1.2 else segs

                # Build 3 s sub-windows from source_ivs (up to 60 s total) for high-quality centroid & consistency
                win_clips = []
                win_meta = []  # (start, end, rms)
                collected = 0.0
                for s, e in sorted(source_ivs, key=lambda iv: iv[1] - iv[0], reverse=True):
                    dur = e - s
                    if dur < 0.8:
                        continue
                    cur = s
                    while cur < e - 0.6 and collected < 60.0:
                        nxt = min(e, cur + ENROL_WIN)
                        if e - nxt < 0.8:
                            nxt = e
                        clip = x[int(cur * RATE):int(nxt * RATE)]
                        if len(clip) >= int(0.8 * RATE):
                            win_clips.append(clip)
                            win_meta.append((cur, nxt, float(np.sqrt(np.mean(clip * clip) + 1e-12))))
                            collected += (nxt - cur)
                        cur = nxt

                embedding = None
                consistency = 0.0
                sample = None
                if win_clips:
                    ws = self._embed_many_locked(win_clips)
                    mean_v = unit_vec(np.mean(ws, axis=0))
                    cos = np.sort(ws @ mean_v)
                    consistency = round(float(cos[len(cos) // 2]), 3)
                    embedding = mean_v.round(5).tolist()

                    # Choose best clean ~5 s sample clip for human ear-check
                    best_score = -1.0
                    for (s, e, rms_v), w_emb in zip(win_meta, ws):
                        sim = float(np.dot(w_emb, mean_v))
                        dur = e - s
                        # Expand cleanly up to 5.5 s within its clean interval if possible
                        cand_s, cand_e = s, e
                        for iv_s, iv_e in clean_ivs:
                            if iv_s <= s + 0.02 and iv_e >= e - 0.02:
                                cand_e = min(iv_e, s + 5.5)
                                if cand_e - cand_s < 3.5:
                                    cand_s = max(iv_s, cand_e - 5.5)
                                break
                        cand_dur = cand_e - cand_s
                        dur_bonus = min(1.0, cand_dur / 4.0)
                        energy_bonus = min(1.0, rms_v / 0.05)
                        sc = sim * 0.6 + dur_bonus * 0.25 + energy_bonus * 0.15
                        if sc > best_score:
                            best_score = sc
                            sample = {'start': round(cand_s, 2), 'end': round(cand_e, 2)}
                elif segs:
                    # Very short speaker: single whole-concat embedding if >= 0.4 s
                    cat = np.concatenate([x[int(s * RATE):int(e * RATE)] for s, e in segs])
                    if len(cat) >= int(0.4 * RATE):
                        embedding = self._embed_many_locked([cat])[0].round(5).tolist()
                        consistency = 0.5
                    longest = max(segs, key=lambda iv: iv[1] - iv[0])
                    sample = {'start': round(longest[0], 2), 'end': round(min(longest[1], longest[0] + 5.5), 2)}

                speakers_out.append({
                    'id': spk,
                    'talkSecs': round(talk_secs, 2),
                    'cleanSecs': round(clean_secs, 2),
                    'turnCount': len(segs),
                    'consistency': consistency,
                    'sample': sample,
                    'embedding': embedding,
                })

            return {
                'secs': round(secs, 2),
                'method': method,
                'ms': round((time.time() - t0) * 1000),
                'segments': segments_out,
                'speakers': speakers_out,
            }


class Handler(BaseHTTPRequestHandler):
    model: Model = None

    def log_message(self, *a):
        pass

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n) if n else b''

    def do_GET(self):
        if self.path.startswith('/health'):
            probe = self.model.probe_asr_worker()
            return self._json(200, {
                'model': 'nvidia/speakerverification_en_titanet_large',
                'device': self.model.device,
                'dim': DIM,
                'diarizer': SORTFORMER_MODEL if self.model.enable_diarizer else 'titanet-cluster',
                'diarizerLoaded': self.model.diarizer is not None,
                'diarizerError': self.model.diarizer_error,
                'asrEnsembleAvailable': bool(probe.get('asrEnsembleAvailable')),
                'forcedAlignerAvailable': bool(probe.get('forcedAlignerAvailable')),
            })
        self._json(404, {'error': 'not found'})

    def do_POST(self):
        t0 = time.time()
        try:
            parsed = urlparse(self.path)
            route = parsed.path
            qs = parse_qs(parsed.query)
            if route == '/asr-ensemble':
                body = json.loads(self._body().decode('utf-8') or '{}')
                if not isinstance(body.get('clips'), list) or not body['clips']:
                    return self._json(400, {'error': 'clips array required'})
                probe = self.model.probe_asr_worker()
                if not probe.get('asrEnsembleAvailable'):
                    return self._json(501, {'error': 'local ASR ensemble unavailable'})
                out = self.model.asr_ensemble(body)
                return self._json(200, out)
            if route == '/align':
                body = json.loads(self._body().decode('utf-8') or '{}')
                if not isinstance(body.get('items'), list) or not body['items']:
                    return self._json(400, {'error': 'items array required'})
                probe = self.model.probe_asr_worker()
                if not probe.get('forcedAlignerAvailable'):
                    return self._json(501, {'error': 'local forced aligner unavailable'})
                out = self.model.align_words(body)
                return self._json(200, out)
            x = pcm_to_float(self._body())
            secs = len(x) / RATE
            if secs < 0.2:
                return self._json(400, {'error': 'too short: %.2f s' % secs})
            if route == '/embed':
                ps = [(s, e) for s, e in pieces(len(x), ENROL_WIN, ENROL_WIN) if e - s >= RATE]
                whole = self.model.embed_many([x[:60 * RATE]])[0]
                ws = self.model.embed_many([x[s:e] for s, e in ps]) if ps else np.zeros((0, DIM), np.float32)
                return self._json(200, {
                    'secs': round(secs, 2),
                    'embedding': whole.round(5).tolist(),
                    'windows': ws.round(5).tolist(),
                    'ms': round((time.time() - t0) * 1000),
                })
            if route == '/check':
                raw = self.headers.get('X-Voice-Prints')
                if not raw:
                    return self._json(400, {'error': 'X-Voice-Prints header missing'})
                prints = np.frombuffer(base64.b64decode(raw), dtype='<f4').reshape(-1, DIM)
                ps = pieces(len(x), WIN, HOP) if secs > MIN_FOR_WINDOWS else []
                whole = self.model.embed_many([x])
                es = np.concatenate([whole, self.model.embed_many([x[s:e] for s, e in ps])]) if ps else whole
                scores = es @ prints.T
                best = scores.max(1)
                out = {
                    'secs': round(secs, 2),
                    'score': round(float(best[0]), 4),
                    'ms': round((time.time() - t0) * 1000),
                    'windows': [
                        {'start': round(s / RATE, 2), 'end': round(e / RATE, 2), 'score': round(float(v), 4)}
                        for (s, e), v in zip(ps, best[1:])
                    ],
                }
                return self._json(200, out)
            if route == '/diarize':
                max_spk = int((qs.get('max_speakers') or ['8'])[0])
                chunk_s = float((qs.get('chunk_secs') or [str(DIARIZE_CHUNK_SECS)])[0])
                out = self.model.diarize(x, max_speakers=max(2, min(16, max_spk)), chunk_secs=chunk_s)
                return self._json(200, out)
            self._json(404, {'error': 'not found'})
        except Exception as e:
            self._json(500, {'error': str(e)})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--port', type=int, default=8079)
    ap.add_argument('--device', default='cuda')
    ap.add_argument('--no-diarize', action='store_true', help='disable Sortformer and use TitaNet clustering fallback')
    ap.add_argument('--diarizer-idle-secs', type=int, default=600, help='unload Sortformer after N idle seconds (0=keep loaded)')
    a = ap.parse_args()
    t = time.time()
    Handler.model = Model(a.device, enable_diarizer=not a.no_diarize, diarizer_idle_secs=a.diarizer_idle_secs)
    print(f'speaker service: TitaNet-large + Sortformer (lazy) on {a.device}, loaded in {time.time() - t:.1f} s, http://{a.host}:{a.port}', flush=True)
    ThreadingHTTPServer((a.host, a.port), Handler).serve_forever()


if __name__ == '__main__':
    main()
