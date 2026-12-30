#!/usr/bin/env python3
"""Chattering Kokoro-82M Text-to-Speech HTTP service.

Supports BOTH:
  - Chattering native contract: POST /tts { text, voice?, speed? } -> raw 24 kHz s16le PCM + X-Sample-Rate: 24000
  - OpenAI-compatible contract: POST /v1/audio/speech { input, voice?, speed?, response_format: "pcm" }
  - Health probe:               GET  /health -> { ok, model, device, defaultVoice, sampleRate }
"""
import io
import os
import threading
import time
import wave

import numpy as np
import torch
from fastapi import FastAPI, Response
from pydantic import BaseModel

PORT = int(os.environ.get("KOKORO_PORT", "8880"))
DEFAULT_VOICE = os.environ.get("KOKORO_DEFAULT_VOICE", "bm_george")
DEFAULT_LANG = os.environ.get("KOKORO_LANG", "a")
SAMPLE_RATE = 24000
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"

app = FastAPI()
lock = threading.Lock()
pipelines = {}


def get_pipeline(lang_code: str):
    code = (lang_code or DEFAULT_LANG or "a")[0].lower()
    if code not in pipelines:
        from kokoro import KPipeline

        print(f"[kokoro] initializing pipeline lang={code} on {DEVICE} ...", flush=True)
        pipelines[code] = KPipeline(lang_code=code, device=DEVICE)
    return pipelines[code]


def synthesize_pcm(text: str, voice: str = "", speed: float = 1.0) -> bytes:
    spoken = str(text or "").strip()
    if not spoken:
        return b""
    v = (voice or DEFAULT_VOICE).strip() or DEFAULT_VOICE
    lang_code = v[0].lower() if len(v) >= 2 and v[1] in ("f", "m") else DEFAULT_LANG
    sp = max(0.5, min(2.0, float(speed or 1.0)))
    with lock:
        pipe = get_pipeline(lang_code)
        chunks = []
        for _, _, audio in pipe(spoken, voice=v, speed=sp):
            if audio is not None and len(audio):
                arr = np.asarray(audio, dtype=np.float32)
                pcm = np.clip(arr * 32767.0, -32768, 32767).astype("<i2")
                chunks.append(pcm.tobytes())
    return b"".join(chunks)


def pcm_to_wav(pcm: bytes) -> bytes:
    bio = io.BytesIO()
    with wave.open(bio, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(pcm)
    return bio.getvalue()


class NativeTtsBody(BaseModel):
    text: str
    voice: str | None = None
    speed: float = 1.0


class OpenAiSpeechBody(BaseModel):
    model: str = "kokoro"
    input: str
    voice: str | None = None
    speed: float = 1.0
    response_format: str = "pcm"


@app.on_event("startup")
def _startup():
    t0 = time.time()
    get_pipeline(DEFAULT_LANG)
    print(f"[kokoro] ready in {time.time() - t0:.1f}s on {DEVICE}", flush=True)


@app.get("/health")
def health():
    return {
        "ok": True,
        "model": "kokoro-82m",
        "device": DEVICE,
        "defaultVoice": DEFAULT_VOICE,
        "sampleRate": SAMPLE_RATE,
    }


@app.post("/tts")
def tts_native(body: NativeTtsBody):
    pcm = synthesize_pcm(body.text, body.voice or DEFAULT_VOICE, body.speed)
    return Response(
        content=pcm,
        media_type="application/octet-stream",
        headers={"X-Sample-Rate": str(SAMPLE_RATE)},
    )


@app.post("/v1/audio/speech")
def tts_openai(body: OpenAiSpeechBody):
    pcm = synthesize_pcm(body.input, body.voice or DEFAULT_VOICE, body.speed)
    if (body.response_format or "pcm").lower() == "wav":
        return Response(content=pcm_to_wav(pcm), media_type="audio/wav", headers={"X-Sample-Rate": str(SAMPLE_RATE)})
    return Response(content=pcm, media_type="application/octet-stream", headers={"X-Sample-Rate": str(SAMPLE_RATE)})


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=PORT)
