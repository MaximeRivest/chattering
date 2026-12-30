#!/usr/bin/env python3
"""Chattering Parakeet TDT v3 Speech-to-Text HTTP + WebSocket bridge.

Implements Chattering's exact speech service contract:
  GET  /health      -> { ok, model, device }
  POST /transcribe  -> raw 16 kHz mono s16le PCM -> text/plain transcript
  WS   /stream      -> binary 16 kHz s16le PCM frames -> JSON { type: "preview", committed, stable, volatile }
"""
import asyncio
import os
import tempfile
import threading
import time
import wave

import numpy as np
import torch
from fastapi import FastAPI, Request, Response, WebSocket, WebSocketDisconnect

MODEL_NAME = os.environ.get("PARAKEET_MODEL", "nvidia/parakeet-tdt-0.6b-v3")
PORT = int(os.environ.get("PARAKEET_PORT", "8078"))
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
RATE = 16000

app = FastAPI()
lock = threading.Lock()
asr_model = None


def load_model():
    global asr_model
    if asr_model is not None:
        return asr_model
    t0 = time.time()
    import nemo.collections.asr as nemo_asr

    print(f"[parakeet] loading {MODEL_NAME} on {DEVICE} ...", flush=True)
    m = nemo_asr.models.ASRModel.from_pretrained(model_name=MODEL_NAME)
    m = m.to(DEVICE)
    m.eval()
    asr_model = m
    print(f"[parakeet] ready in {time.time() - t0:.1f}s", flush=True)
    return asr_model


def transcribe_pcm(raw: bytes) -> str:
    if len(raw) < 3200:
        return ""
    if len(raw) % 2:
        raw = raw[:-1]
    model = load_model()
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=True) as tmp:
        with wave.open(tmp.name, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(RATE)
            wf.writeframes(raw)
        with lock, torch.inference_mode():
            out = model.transcribe([tmp.name], batch_size=1, verbose=False)
    if not out:
        return ""
    first = out[0]
    text = getattr(first, "text", first)
    return str(text or "").strip()


@app.on_event("startup")
def _startup():
    load_model()


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL_NAME, "device": DEVICE}


@app.post("/transcribe")
async def transcribe(req: Request):
    raw = await req.body()
    text = await asyncio.to_thread(transcribe_pcm, raw)
    return Response(content=text, media_type="text/plain; charset=utf-8")


@app.websocket("/stream")
async def stream(ws: WebSocket):
    await ws.accept()
    interim_ms = 0
    try:
        interim_ms = max(0, min(5000, int(ws.query_params.get("interim", "0") or 0)))
    except ValueError:
        interim_ms = 0
    buf = bytearray()
    last_preview = time.monotonic()
    try:
        while True:
            msg = await ws.receive()
            if msg.get("bytes"):
                buf.extend(msg["bytes"])
                now = time.monotonic()
                if interim_ms > 0 and len(buf) >= RATE * 2 and (now - last_preview) * 1000 >= interim_ms:
                    last_preview = now
                    text = await asyncio.to_thread(transcribe_pcm, bytes(buf))
                    await ws.send_json({"type": "preview", "committed": "", "stable": text, "volatile": ""})
            elif msg.get("type") == "websocket.disconnect":
                break
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        try:
            await ws.send_json({"type": "error", "error": str(exc)})
        except Exception:
            pass


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=PORT)
