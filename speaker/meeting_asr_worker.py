#!/usr/bin/env python3
"""On-demand GPU worker for Chattering Meetings Pass-2 transcript refinement (design/117).

Invoked strictly on demand by `speaker/speaker_service.py` under its GPU lock
(so Sortformer is unloaded first and 0 MB of VRAM stays resident between calls).

Modes:
  --mode probe   Fast offline check of CUDA + cached Qwen3-ASR / Whisper-turbo / ForcedAligner
  --mode asr     Run Qwen3-ASR-1.7B (auto language) -> unload -> Whisper-large-v3-turbo (hinted lang) -> unload
  --mode align   Run Qwen3-ForcedAligner-0.6B -> millisecond word timestamps preserving display punctuation

Input / Output: JSON on stdin -> single JSON line on stdout (all logs/warnings go to stderr).
"""
import argparse
import gc
import glob
import json
import logging
import os
import re
import sys
import time
import unicodedata
import wave

import numpy as np

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

QWEN3_ASR_REPO = "Qwen/Qwen3-ASR-1.7B"
WHISPER_TURBO_REPO = "openai/whisper-large-v3-turbo"
FORCED_ALIGNER_REPO = "Qwen/Qwen3-ForcedAligner-0.6B"

# Map Qwen3-ASR detected language names to Whisper language tokens and ForcedAligner names
WHISPER_LANG_MAP = {
    "french": "french", "english": "english", "spanish": "spanish",
    "german": "german", "italian": "italian", "portuguese": "portuguese",
    "dutch": "dutch", "russian": "russian", "chinese": "chinese",
    "japanese": "japanese", "korean": "korean", "arabic": "arabic",
    "polish": "polish", "turkish": "turkish", "hindi": "hindi",
    "swedish": "swedish", "ukrainian": "ukrainian", "vietnamese": "vietnamese",
}
ALIGNER_LANGS = {
    "Chinese", "English", "Cantonese", "French", "German", "Italian",
    "Japanese", "Korean", "Portuguese", "Russian", "Spanish",
}


def find_cached_snapshot(repo_id):
    """Locate a complete local HF snapshot even if refs/main is absent."""
    hub_dirs = []
    if os.environ.get("HF_HUB_CACHE"):
        hub_dirs.append(os.environ["HF_HUB_CACHE"])
    if os.environ.get("HF_HOME"):
        hub_dirs.append(os.path.join(os.environ["HF_HOME"], "hub"))
    hub_dirs.append(os.path.expanduser("~/.cache/huggingface/hub"))
    folder = "models--" + repo_id.replace("/", "--")
    for hub in hub_dirs:
        snaps = sorted(glob.glob(os.path.join(hub, folder, "snapshots", "*")))
        for s in reversed(snaps):
            if os.path.isfile(os.path.join(s, "config.json")) and (
                glob.glob(os.path.join(s, "*.safetensors")) or os.path.isfile(os.path.join(s, "model.safetensors"))
            ):
                return s
    return None


def read_wav_f32(path):
    with wave.open(path, "rb") as wf:
        raw = wf.readframes(wf.getnframes())
    if len(raw) % 2:
        raw = raw[:-1]
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def _remap_qwen3_thinker_sd(snap, for_aligner=False, device="cpu", dtype=None):
    from safetensors.torch import load_file
    sd = {}
    for sf in sorted(glob.glob(os.path.join(snap, "*.safetensors"))):
        for k, v in load_file(sf, device=device).items():
            nk = k
            if nk.startswith("thinker.audio_tower.proj1."):
                nk = "model.multi_modal_projector.linear_1." + nk[len("thinker.audio_tower.proj1."):]
            elif nk.startswith("thinker.audio_tower.proj2."):
                nk = "model.multi_modal_projector.linear_2." + nk[len("thinker.audio_tower.proj2."):]
            elif nk.startswith("thinker.audio_tower."):
                nk = "model.audio_tower." + nk[len("thinker.audio_tower."):]
            elif nk.startswith("thinker.model."):
                nk = "model.language_model." + nk[len("thinker.model."):]
            elif nk == "thinker.lm_head.weight" and for_aligner:
                nk = "score.weight"
            elif nk.startswith("thinker.lm_head."):
                nk = "lm_head." + nk[len("thinker.lm_head."):]
            if dtype is not None and v.is_floating_point() and v.dtype != dtype:
                v = v.to(dtype=dtype)
            sd[nk] = v
    return sd


def _load_qwen3_fast(cls, snap, for_aligner, device, dtype, torch):
    """Instantiate on meta device (zero CPU random init!) and assign weights directly onto GPU."""
    cfg = _build_qwen3_config(snap, for_aligner=for_aligner)
    with torch.device("meta"):
        model = cls(cfg)
    sd = _remap_qwen3_thinker_sd(snap, for_aligner=for_aligner, device=device, dtype=dtype)
    model.load_state_dict(sd, strict=True, assign=True)
    del sd
    # Re-init the two tiny non-persistent buffers (RoPE inv_freq & audio sinusoids) on target device
    for mod in model.modules():
        if hasattr(mod, "inv_freq") and getattr(mod, "inv_freq").device.type == "meta":
            mod.__init__(mod.config)
            mod.to(device=device)
        if hasattr(mod, "positional_embedding") and isinstance(getattr(mod, "positional_embedding"), torch.Tensor):
            pe = mod.positional_embedding
            if pe.device.type == "meta":
                mod.__init__(pe.shape[0], pe.shape[1])
                mod.to(device=device, dtype=dtype)
    return model.to(device=device, dtype=dtype).eval()


def _build_qwen3_config(snap, for_aligner=False):
    from transformers import Qwen3ASRConfig
    raw_cfg = json.load(open(os.path.join(snap, "config.json"), "r", encoding="utf-8"))
    tc = dict(raw_cfg["thinker_config"])
    tc["audio_config"] = dict(tc["audio_config"])
    if tc["audio_config"].get("model_type") == "qwen3_asr_audio_encoder":
        tc["audio_config"]["model_type"] = "qwen3_asr_encoder"
    tc["text_config"] = dict(tc["text_config"])
    if tc["text_config"].get("model_type") == "qwen3_asr_text":
        tc["text_config"]["model_type"] = "qwen3"
    cfg = Qwen3ASRConfig(**{k: v for k, v in tc.items() if k != "model_type"})
    if for_aligner:
        cfg.num_labels = tc.get("classify_num") or raw_cfg.get("classify_num") or 5000
        cfg.token_classification_bias = False
        cfg.timestamp_token_id = raw_cfg.get("timestamp_token_id", 151705)
        cfg.timestamp_segment_time = raw_cfg.get("timestamp_segment_time", 80.0)
    return cfg


def _pad_qwen_audio_and_inputs(audio_f32, proc, text_str, torch):
    rem = len(audio_f32) % 16000
    if rem:
        audio_f32 = np.pad(audio_f32, (0, 16000 - rem))
    inputs = proc(text=text_str, audio=audio_f32, return_tensors="pt")
    if "input_features" in inputs:
        tlen = inputs["input_features"].shape[-1]
        if tlen % 100 != 0:
            pad_n = 100 - (tlen % 100)
            inputs["input_features"] = torch.nn.functional.pad(inputs["input_features"], (0, pad_n))
            if "input_features_mask" in inputs:
                inputs["input_features_mask"] = torch.nn.functional.pad(inputs["input_features_mask"], (0, pad_n))
    return inputs


def _norm_alnum(s):
    s = unicodedata.normalize("NFC", s or "").lower().replace("’", "'")
    return re.sub(r"[^0-9a-zàâäéèêëîïôöùûüçæœ]+", "", s)


def map_aligned_to_display_words(text, aligned_items):
    """Map Qwen3-ForcedAligner word tokens (which strip hyphens/punctuation) back onto
    original whitespace-delimited display tokens so 'tu vas-tu', 'd'hier', and 'OK,' keep
    their exact punctuation while inheriting millisecond start/end timestamps.
    """
    display = [w for w in str(text or "").strip().split() if w]
    if not display or not aligned_items:
        return [{"word": it["text"], "start": float(it["start_time"]), "end": float(it["end_time"])} for it in (aligned_items or [])]

    # Walk aligned_items alongside display words by consuming matching normalized characters
    out = []
    ai = 0
    n_al = len(aligned_items)
    last_t = 0.0
    for dw in display:
        dk = _norm_alnum(dw)
        if not dk:
            # Pure punctuation token (e.g. "?", "«") — attach to previous word or hold current time
            if out:
                out[-1]["word"] = out[-1]["word"] + " " + dw
            else:
                out.append({"word": dw, "start": last_t, "end": last_t})
            continue
        if ai >= n_al:
            out.append({"word": dw, "start": last_t, "end": last_t})
            continue
        start_t = float(aligned_items[ai]["start_time"])
        end_t = float(aligned_items[ai]["end_time"])
        acc = _norm_alnum(aligned_items[ai]["text"])
        ai += 1
        # If ForcedAligner split one display token into multiple sub-pieces (e.g. "qu'est-ce" -> "qu'est", "ce")
        while ai < n_al and len(acc) < len(dk) and dk.startswith(acc + _norm_alnum(aligned_items[ai]["text"])):
            acc += _norm_alnum(aligned_items[ai]["text"])
            end_t = float(aligned_items[ai]["end_time"])
            ai += 1
        last_t = end_t
        out.append({"word": dw, "start": round(start_t, 3), "end": round(end_t, 3)})
    return out


def do_probe():
    q_snap = find_cached_snapshot(QWEN3_ASR_REPO)
    w_snap = find_cached_snapshot(WHISPER_TURBO_REPO)
    a_snap = find_cached_snapshot(FORCED_ALIGNER_REPO)
    cuda = False
    tf_ver = None
    try:
        import torch
        import transformers
        cuda = bool(torch.cuda.is_available())
        tf_ver = getattr(transformers, "__version__", None)
    except Exception:
        pass
    return {
        "ok": True,
        "cuda": cuda,
        "transformers": tf_ver,
        "hasQwen3Asr": bool(q_snap),
        "hasWhisperTurbo": bool(w_snap),
        "hasForcedAligner": bool(a_snap),
        "asrEnsembleAvailable": bool(cuda and q_snap and w_snap),
        "forcedAlignerAvailable": bool(cuda and a_snap),
    }


def do_asr(spec):
    import torch
    import warnings
    warnings.filterwarnings("ignore")
    logging.disable(logging.WARNING)

    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    clips = spec.get("clips") or []
    results = {c["key"]: {"qwen3": "", "whisper": "", "language": ""} for c in clips}
    timings = {}
    if not clips:
        return {"ok": True, "results": results, "dominantLanguage": "", "ms": timings}

    audio_cache = {c["key"]: read_wav_f32(c["wavPath"]) for c in clips}
    lang_votes = {}

    # ---- Stage 1: Qwen3-ASR-1.7B (auto language -> also detects dominant meeting language) ----
    q_snap = find_cached_snapshot(QWEN3_ASR_REPO)
    if q_snap:
        t0 = time.time()
        from transformers import Qwen3ASRForConditionalGeneration, Qwen3ASRProcessor
        proc = Qwen3ASRProcessor.from_pretrained(q_snap, local_files_only=True)
        model = _load_qwen3_fast(Qwen3ASRForConditionalGeneration, q_snap, False, device, dtype, torch)

        for c in clips:
            key = c["key"]
            audio_f32 = audio_cache[key]
            if len(audio_f32) < 1600:
                continue
            hint_lang = c.get("language") or ""
            asst_prefix = f"language {hint_lang}<asr_text>" if hint_lang else ""
            chat_str = (
                "<|im_start|>system\n<|im_end|>\n"
                "<|im_start|>user\n<|audio_start|><|audio_pad|><|audio_end|><|im_end|>\n"
                f"<|im_start|>assistant\n{asst_prefix}"
            )
            inputs = _pad_qwen_audio_and_inputs(audio_f32, proc, chat_str, torch)
            inputs = {
                k: (v.to(device, dtype=dtype) if isinstance(v, torch.Tensor) and v.is_floating_point()
                    else (v.to(device) if isinstance(v, torch.Tensor) else v))
                for k, v in inputs.items()
            }
            with torch.inference_mode():
                out = model.generate(**inputs, max_new_tokens=512, do_sample=False)
            gen = proc.batch_decode(out[:, inputs["input_ids"].shape[1]:], skip_special_tokens=True)[0]
            det_lang = hint_lang
            ml = re.match(r"^\s*language\s+([A-Za-z]+)", gen)
            if ml:
                det_lang = ml.group(1)
            mt = re.search(r"<asr_text>(.*)", gen, re.S)
            txt = mt.group(1) if mt else re.sub(r"^\s*language\s+[A-Za-z]+\s*", "", gen)
            txt = txt.strip()
            results[key]["qwen3"] = txt
            results[key]["language"] = det_lang
            if det_lang:
                # Weight language votes by clip duration so longer speech anchors short clips
                lang_votes[det_lang] = lang_votes.get(det_lang, 0.0) + (len(audio_f32) / 16000.0)

        del model, proc
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()
        timings["qwen3"] = round((time.time() - t0) * 1000)

    dominant_lang = max(lang_votes.items(), key=lambda kv: kv[1])[0] if lang_votes else ""
    whisper_lang = WHISPER_LANG_MAP.get(dominant_lang.lower())

    # ---- Stage 2: Whisper-large-v3-turbo (hinted with detected language, anti-loop guard) ----
    w_snap = find_cached_snapshot(WHISPER_TURBO_REPO)
    if w_snap:
        t0 = time.time()
        from transformers import WhisperForConditionalGeneration, WhisperProcessor
        wproc = WhisperProcessor.from_pretrained(w_snap, local_files_only=True)
        wmodel = WhisperForConditionalGeneration.from_pretrained(w_snap, dtype=dtype, local_files_only=True).to(device).eval()

        step = 29 * 16000
        for c in clips:
            key = c["key"]
            audio_f32 = audio_cache[key]
            if len(audio_f32) < 1600:
                continue
            clip_lang = WHISPER_LANG_MAP.get((c.get("language") or "").lower()) or whisper_lang
            parts = []
            for off in range(0, len(audio_f32), step):
                chunk = audio_f32[off:off + step]
                if len(chunk) < 1600:
                    continue
                feats = wproc.feature_extractor(chunk, sampling_rate=16000, return_tensors="pt").input_features.to(device, dtype)
                kw = dict(input_features=feats, max_new_tokens=384, do_sample=False, num_beams=1, no_repeat_ngram_size=4)
                if clip_lang:
                    kw["language"] = clip_lang
                    kw["task"] = "transcribe"
                with torch.inference_mode():
                    out = wmodel.generate(**kw)
                piece = wproc.batch_decode(out, skip_special_tokens=True)[0].strip()
                if piece:
                    parts.append(piece)
            results[key]["whisper"] = " ".join(parts).strip()

        del wmodel, wproc
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()
        timings["whisper"] = round((time.time() - t0) * 1000)

    return {"ok": True, "results": results, "dominantLanguage": dominant_lang, "ms": timings}


def do_align(spec):
    import torch
    import warnings
    warnings.filterwarnings("ignore")
    logging.disable(logging.WARNING)

    items = spec.get("items") or []
    out_map = {}
    if not items:
        return {"ok": True, "results": out_map, "ms": 0}

    a_snap = find_cached_snapshot(FORCED_ALIGNER_REPO)
    if not a_snap:
        return {"ok": False, "error": "Qwen3-ForcedAligner-0.6B not cached locally"}

    t0 = time.time()
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if device == "cuda" else torch.float32

    from transformers import Qwen3ASRForTokenClassification, Qwen3ASRProcessor
    proc = Qwen3ASRProcessor.from_pretrained(a_snap, local_files_only=True)
    model = _load_qwen3_fast(Qwen3ASRForTokenClassification, a_snap, True, device, dtype, torch)

    ts_tok = proc.tokenizer.decode([model.config.timestamp_token_id])
    for item in items:
        key = item["key"]
        text = str(item.get("text") or "").strip()
        if not text:
            out_map[key] = []
            continue
        audio_f32 = read_wav_f32(item["wavPath"])
        if len(audio_f32) < 1600:
            out_map[key] = []
            continue
        lang = item.get("language") or "English"
        if lang not in ALIGNER_LANGS:
            # Capitalize match or default English (handles Latin scripts uniformly)
            cap = lang.capitalize()
            lang = cap if cap in ALIGNER_LANGS else "English"
        words = proc.split_words_for_alignment(text, lang)
        if not words:
            out_map[key] = []
            continue
        aligned_text = "<|audio_start|><|audio_pad|><|audio_end|>" + "".join(f"{w}{ts_tok}{ts_tok}" for w in words)
        inputs = _pad_qwen_audio_and_inputs(audio_f32, proc, aligned_text, torch)
        inputs = {
            k: (v.to(device, dtype=dtype) if isinstance(v, torch.Tensor) and v.is_floating_point()
                else (v.to(device) if isinstance(v, torch.Tensor) else v))
            for k, v in inputs.items()
        }
        with torch.inference_mode():
            out = model(**inputs)
        aligned = proc.decode_forced_alignment(
            out.logits, inputs["input_ids"], [words],
            model.config.timestamp_token_id, model.config.timestamp_segment_time,
        )[0]
        out_map[key] = map_aligned_to_display_words(text, aligned)

    del model, proc
    gc.collect()
    if device == "cuda":
        torch.cuda.empty_cache()
    return {"ok": True, "results": out_map, "ms": round((time.time() - t0) * 1000)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", required=True, choices=["probe", "asr", "align"])
    args = ap.parse_args()
    try:
        if args.mode == "probe":
            res = do_probe()
        else:
            raw = sys.stdin.read()
            spec = json.loads(raw) if raw.strip() else {}
            res = do_asr(spec) if args.mode == "asr" else do_align(spec)
        sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except Exception as e:
        sys.stdout.write(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        sys.exit(1)


if __name__ == "__main__":
    main()
