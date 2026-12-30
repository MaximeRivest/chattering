# 123 — Pluggable AI Services & Cross-Platform Meeting Capture

*2026-12-30. Wave 1 · Mission 7 of Startup Chattering: Cloud APIs on Day 1 (zero GPUs) ↔ Self-Hosted GPU Stack on Day 30 (100% compatible with `lambda`), plus bot-free meeting capture on Linux, macOS, and Windows.*

## The Job

Chattering's four auxiliary AI capabilities — **Speech-to-Text (STT)**, **Speaker Diarization**, **Text-to-Speech (TTS)**, and **Semantic Search** — previously assumed custom GPU services running on a personal server (`lambda`: Parakeet TDT v3, TitaNet + Streaming Sortformer, Kokoro, ColBERT), and desktop meeting capture assumed Linux/PipeWire.

A startup adopting Chattering should be able to:

1. **Launch on Day 1 with zero GPUs** using standard cloud APIs (OpenAI Audio/Speech/Embeddings, Deepgram, ElevenLabs, or any OpenAI-compatible endpoint such as Groq, Voyage, Jina, faster-whisper-server, or Kokoro-FastAPI) — or turn individual services cleanly **Off** without dead buttons or errors.
2. **Plug in their own GPU box on Day 30** using one packaged Docker Compose bundle (`deploy/gpu-services/`) and a single Hub registration command (`register-hub.js`), keeping 100% backwards compatibility with existing bare-metal `lambda` deployments (`speechUrl`, `ttsUrl`, `speakerUrl`, `semanticUrl`, and `SPEECH_URL` / `KOKORO_URL` / `SPEAKER_URL`).
3. **Capture bot-free dual-track meetings across the entire team** — macOS laptops, Windows workstations, and Linux desktops — behind one identical pre-buffer, VAD, offline spool, and upload contract.

## Architecture

| Layer | Module(s) | Responsibility |
|---|---|---|
| **1. Pure Provider Layer** | `ai-service-providers.js` (HTTP-only, zero `fs`/`child_process`) | Unified provider registry, backwards-compatible config resolver (`auto` → legacy URLs), WAV/PCM/multipart codecs, async `transcribeAudio`, `diarizeAudio`, `embedVoice`, `synthesizeSpeechChunk`, `embedTexts`, and live `probeService(kind, cfg)`. |
| **2. Hub Encrypted Secrets Store** | `ai-services-secrets.js` (`DATA_DIR/ai-services-secrets.json`, `0600`) | AES-256-GCM encryption at rest using hub-owned 32-byte key (`DATA_DIR/ai-services.key` `0600` or `CHATTERING_SECRETS_KEY`). Never stored in `settings.json`; never returned in plaintext over HTTP. |
| **3. Local SQLite Vector Index** | `semantic-embeddings.js` (`CACHE_DIR/semantic-vectors.db`) | Zero-GPU dense vector cache using Node's built-in `node:sqlite`. Stores L2-normalized Float32 embeddings per namespace, tracks model signature for automatic reset on model change, and combines cosine recall with FTS5 lexical candidate boosts. |
| **4. Admin & Capability API** | `ai-services-routes.js`, `policy.js` | `GET /api/ai-services` (`member` / `ACCOUNT_ROUTES: 'index'`), `PUT`/`POST /api/ai-services` (`owner`), `POST /api/ai-services/test` (`owner`) supporting unsaved draft testing before committing. |
| **5. Packaged GPU Bundle** | `deploy/gpu-services/` | Docker Compose v2 with profiles (`speech`, `speaker`, `tts`, `semantic`, `all`), healthchecks, persistent HF/SQLite volumes, `127.0.0.1` default bind, and `register-hub.js` one-command health probe + Hub cutover. |
| **6. Cross-Platform Capture** | `meeting-capture-platform.js`, `meeting-capture.js`, `hotkeys-device.js`, `chattering` CLI | Uniform OS adapter interface (`pipewire`, `macos-coreaudio`, `windows-wasapi`) + `chattering meetings doctor` / `hotkeys meeting doctor`. |
| **7. Settings UI** | `ai-services-ui.js`, `ai-services.css` | Settings → **AI services** panel with Off / Cloud API / Self-Hosted GPU toggles, masked key status, live latency **Test** button, read-only view for members, and explicit light/dark/binary e-ink styling. |

## Capability Matrix

| Capability | Off | Cloud API (Day 1, Zero GPU) | Self-Hosted GPU (Day 30) |
|---|---|---|---|
| **Speech-to-Text (`stt`)** | `none` | `openai` (`/v1/audio/transcriptions`), `deepgram` (`/v1/listen`, Nova-3 + streaming URL builder), `openai-compatible` (Groq, faster-whisper-server, Speaches) | `local-parakeet` (Parakeet TDT 0.6B v3 `/transcribe` + `/stream` WS) |
| **Diarization (`diarization`)** | `none` (dual-track `Me` vs `Remote`) | `provider-native` (uses speaker labels directly from Deepgram / diarizing OpenAI STT with zero duplicate transcription) | `local-speaker` (`speaker/speaker_service.py`: Sortformer v2.1 + 192-d TitaNet cross-meeting voice directory) |
| **Text-to-Speech (`tts`)** | `none` (local chime stays active) | `openai` (`/v1/audio/speech` 24 kHz PCM), `elevenlabs` (`/v1/text-to-speech/:id?output_format=pcm_24000`), `openai-compatible` (Kokoro-FastAPI, OpenedAI Speech) | `local-kokoro` (Kokoro `/tts` raw 24 kHz PCM) |
| **Semantic Search (`semantic`)** | `none` (SQLite FTS5 lexical only) | `openai-embeddings`, `openai-compatible` (Voyage, Jina, OpenRouter, Ollama) → local SQLite vector store | `local-colbert` (`semantic/semantic_server.py`: PyLate `GTE-ModernColBERT-v1` MaxSim) |

## Backwards Compatibility (`lambda` Zero-Regression Guarantee)

Every `aiServices[kind].provider` defaults to `'auto'`:
- If `SPEECH_URL` or `settings.speechUrl` is set → resolves to `local-parakeet`. Per-person `myVoiceUrl` / `barkUrl` overrides in `speech-engines.js` and live WebSocket `/api/speech/stream` relay continue working unchanged.
- If `SPEAKER_URL` or `settings.speakerUrl` is set → resolves to `local-speaker` (including Sortformer + TitaNet + Pass-2 local GPU ensemble).
- If `KOKORO_URL` or `settings.ttsUrl` is set → resolves to `local-kokoro`.
- If `settings.semanticSearch && settings.semanticUrl` (or `SEMANTIC_URL`) → resolves to `local-colbert`.
- Environment variables (`SPEECH_URL`, `KOKORO_URL`, `SPEAKER_URL`, `SEMANTIC_URL`) continue to win over stored URLs when running under systemd units.

## Secret Hygiene & RBAC

1. **Separated at rest:** API keys never enter `settings.json`. They live solely in `DATA_DIR/ai-services-secrets.json` (AES-256-GCM encrypted, `0600`) with master key in `DATA_DIR/ai-services.key` (`0600`) or `CHATTERING_SECRETS_KEY`.
2. **Never serialized back:** Neither `GET /api/settings` nor `GET /api/ai-services` ever returns a plaintext API key — even to owners/admins. Responses carry only `{ configured: true, hint: "...abcd" }` and `apiKeySource: "store" | "env" | "none"`.
3. **Env fallback:** `OPENAI_API_KEY`, `DEEPGRAM_API_KEY`, and `ELEVENLABS_API_KEY` work automatically without persisting keys on disk.
4. **RBAC:** `policy.js` classifies `GET /api/ai-services` as `member` (and `ACCOUNT_ROUTES: 'index'`), while `PUT/POST /api/ai-services` and `POST /api/ai-services/test` require `owner` (console/owner/admin) and re-check `canManageUsers(identity)` inside the handler.

## Day-1 Cloud → Day-30 GPU Migration Path

1. **Day 1 (0 GPUs):** Admin opens **Settings → AI services**, enters `OPENAI_API_KEY` or `DEEPGRAM_API_KEY` (or sets env vars), enables `openai` / `deepgram` STT, `provider-native` or `none` diarization, `openai` / `elevenlabs` TTS, and `openai-embeddings` semantic search, and clicks **Test** on each card.
2. **Day 30 (Own GPU box):**
   ```bash
   cd deploy/gpu-services
   cp .env.example .env    # set BIND_HOST to Tailscale/LAN IP
   docker compose --profile all up -d --build
   node register-hub.js --host <gpu-ip> --hub https://<hub> --token "$CHATTERING_TOKEN"
   ```
   Switching `semantic` from dense embeddings to `local-colbert` automatically resets the `semsync` ledger so every conversation, note, and meeting is pushed into ColBERT cleanly without user intervention.

## Cross-Platform Meeting Capture

`meeting-capture-platform.js` isolates OS-specific audio capture and call detection behind a single adapter contract (`isAvailable`, `detectCallState`, `getDefaultTargets`, `spawnTrack`, `doctor`) while keeping `meeting-capture.js`'s 60 s RAM pre-buffer, adaptive VAD `TrackSegmenter`, offline disk spool, and upload protocol identical across all three desktop platforms:

- **Linux (`pipewire`):** Wraps `pipewire-watch.js` + `pw-cat -r` (`mic` + `stream.capture.sink=true` sink monitor) unchanged.
- **macOS (`macos-coreaudio`):**
  - Call detection inspects Zoom's active-call `CptHost` process, running native apps (`zoom.us`, `Slack`, `Teams`, `Discord`, `FaceTime`), browser tab titles (Chrome/Brave/Arc/Edge/Safari via JXA `osascript`), and CoreAudio engine state (`ioreg -c IOAudioEngine`).
  - Capture uses a native ScreenCaptureKit / CoreAudio Process Tap helper (`CHATTERING_MACOS_AUDIO_HELPER` or `audiotee`) when installed, or falls back to `ffmpeg -f avfoundation` using the discovered microphone + virtual loopback (`BlackHole 2ch`, `Loopback Audio`, `Soundflower`), degrading cleanly to mic-only if no loopback is configured.
- **Windows (`windows-wasapi`):**
  - Call detection reads visible Win32 window titles plus active microphone owners from Windows' `HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone` (`LastUsedTimeStop == 0`), identifying which exact executable holds the mic without a native C++ hook.
  - Capture uses a native WASAPI loopback helper (`CHATTERING_WIN_AUDIO_HELPER`) when present, else `ffmpeg` WASAPI loopback (`-f wasapi -loopback 1`) or DirectShow (`-f dshow`) microphone + `Stereo Mix` / `VB-Audio Virtual Cable`.
- **Diagnostics:** `chattering meetings doctor` (and `node hotkeys-device.js meeting doctor`) runs platform-specific checks and prints exact remediation commands for missing tools, virtual audio devices, or macOS/Windows privacy permissions.

## Explicit Trade-Offs

1. **macOS system-audio permissions & loopback:** macOS does not expose a zero-permission sink monitor like PipeWire. Teams either install a signed macOS 14.2+ CoreAudio Process Tap / ScreenCaptureKit helper (requires **Screen & System Audio Recording** TCC permission) or install `blackhole-2ch` + a Multi-Output Device. Without either, macOS degrades gracefully to microphone-only capture rather than failing.
2. **Cloud vs. local speaker diarization fidelity:** `provider-native` diarization (Deepgram / OpenAI diarize) separates speakers accurately *within* a single call with zero GPU, but cloud APIs do not return reusable 192-d TitaNet voice embeddings — so automatic cross-meeting speaker recognition ("Sarah from last Tuesday's call") requires `local-speaker` (`speaker_service.py`). Naming a speaker inside a meeting still works in all modes.
3. **Dense embeddings vs. ColBERT late interaction:** Dense embeddings (`text-embedding-3-small`, 1 vector/unit in local SQLite) need zero GPU and ~6 KB/unit, and hybrid FTS5 candidate boosting keeps exact-term queries sharp. However, ColBERT's token-level MaxSim retains higher recall on long technical passages, multi-hop queries, and noisy speech-to-text transcripts; upgrading to `local-colbert` on Day 30 improves recall automatically.
4. **Live WebSocket dictation preview:** `/api/speech/stream` relays raw PCM directly to Parakeet's `/stream` WebSocket. Cloud REST STT providers (`openai`, `openai-compatible`) return `501` on `/api/speech/stream`, so browser dictation skips live interim captions and transcribes the complete recording cleanly via `/api/speech/transcribe` on stop. Deepgram exposes `buildDeepgramStreamUrl()` for future live-stream proxying.
5. **Dual-track vs. single-track with `diarization = none`:** On dual-track desktop captures, turning diarization off still cleanly attributes microphone audio to `Me` and system audio to `Remote`. On single-track room recordings or imported files without a diarizer, all speech lands in one speaker track until a diarizer is enabled and the meeting is reprocessed.

## Wave 2 Integration Notes

- **Company AI Gateway (Mission 3):** Because every cloud provider in `ai-service-providers.js` supports `openai-compatible` with a configurable `baseUrl` and hub-encrypted key, Wave 2's Company AI Gateway can act as a single drop-in `baseUrl` for STT, TTS, and Embeddings with zero schema changes.
- **15-Minute Deploy & SSO (Mission 2):** Setting `OPENAI_API_KEY` / `DEEPGRAM_API_KEY` / `ELEVENLABS_API_KEY` and `CHATTERING_SECRETS_KEY` in the deployment `.env` lets fresh startup installs work immediately on first boot without interactive GPU provisioning.
