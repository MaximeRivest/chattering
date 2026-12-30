# Chattering Self-Hosted GPU Services Bundle

Launch all 4 auxiliary Chattering AI services on your own NVIDIA GPU server with one Docker Compose command — and switch your Chattering Hub from Day-1 Cloud APIs to Day-30 Self-Hosted GPU in seconds.

## Services & Profiles

| Profile | Service | Default Port | Model | Chattering Provider |
|---|---|---:|---|---|
| `--profile speech` | `parakeet-stt` | `8078` | `nvidia/parakeet-tdt-0.6b-v3` | `local-parakeet` |
| `--profile speaker` | `speaker-diarization` | `8079` | NVIDIA TitaNet-large + lazy Streaming Sortformer v2.1 | `local-speaker` |
| `--profile tts` | `kokoro-tts` | `8880` | Kokoro-82M (`/tts` + `/v1/audio/speech`) | `local-kokoro` |
| `--profile semantic` | `colbert-semantic` | `8090` | `lightonai/GTE-ModernColBERT-v1` (PyLate) | `local-colbert` |
| `--profile all` | All 4 services above | `8078–8090` | Complete private voice, meetings & search stack | All 4 local GPU providers |

## Quick Start

### Prerequisites
- Linux host with NVIDIA GPU + drivers (`nvidia-smi` works)
- Docker Engine + Docker Compose v2 + [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)

### 1. Configure `.env`

```bash
cd deploy/gpu-services
cp .env.example .env
# Edit BIND_HOST if your Chattering Hub runs on another machine over Tailscale/LAN
```

> **Security note:** `BIND_HOST` defaults to `127.0.0.1`. For a dedicated GPU box, set `BIND_HOST` to your private Tailscale or WireGuard interface IP (e.g. `100.x.y.z`) and keep ports `8078–8090` firewalled off the public internet.

### 2. Start the Stack

Start everything:

```bash
docker compose --profile all up -d --build
```

Or run only meetings + speech on a smaller GPU:

```bash
docker compose --profile speech --profile speaker up -d --build
```

### 3. Verify Health & Register on Your Chattering Hub

Check service health and latency:

```bash
node deploy/gpu-services/register-hub.js --host 127.0.0.1 --check-only
```

Switch your Chattering Hub from Cloud APIs to your GPU box in one command:

```bash
node deploy/gpu-services/register-hub.js \
  --host 100.86.49.54 \
  --hub https://chattering.example.ts.net \
  --token "$CHATTERING_TOKEN"
```

Or enter the URLs manually in **Settings → AI services** and click **Test** on each card.

## GPU VRAM Budgeting

| Service | Resident VRAM | Peak Active VRAM | Notes |
|---|---:|---:|---|
| `parakeet-stt` (Parakeet TDT 0.6B v3) | ~1.4 GB | ~2.0 GB | Fast EN + FR + 25 languages, `/transcribe` + `/stream` WS |
| `speaker-diarization` (TitaNet-large + Sortformer v2.1) | ~0.35 GB | ~1.6 GB | Sortformer (~1.2 GB) lazy-loads on `/diarize` and auto-unloads after `DIARIZE_IDLE_SECS` (default 10 min) |
| `kokoro-tts` (Kokoro-82M) | ~0.4 GB | ~0.6 GB | 24 kHz PCM read-aloud; serves both `/tts` and OpenAI `/v1/audio/speech` |
| `colbert-semantic` (GTE-ModernColBERT-v1) | ~0.9 GB | ~1.4 GB | Multi-user namespaces (`ns`); derived SQLite cache in `semantic_data` volume |
| **Total (`--profile all`)** | **~3.1 GB** | **~5.6 GB** | **Fits comfortably on a single 8–12 GB GPU** (RTX 3060 / 4060 / 4070 / L4) |

### Dual-GPU Split (Optional)

If your server also hosts a large local LLM on GPU `0` (e.g. an RTX 3090/4090 box like `lambda`), put all 4 auxiliary services on GPU `1` in `.env`:

```ini
GPU_SPEECH_ID=1
GPU_SPEAKER_ID=1
GPU_TTS_ID=1
GPU_SEMANTIC_ID=1
```

## Existing Bare-Metal / Systemd Compatibility

Running Chattering's existing bare-metal systemd units (`speaker/chattering-speaker.service`, `semantic/chattering-semantic.service`, or `SPEECH_URL` / `KOKORO_URL` / `SPEAKER_URL` env vars) remains 100% supported without Docker.
