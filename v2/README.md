# Chattering v2

Clean-slate architecture built around one core rule: **one kind of conversation, one live timeline, one reusable chat box, and one identical translator plug for every AI.**

## Quick start

```bash
./chattering-v2                # http://127.0.0.1:7550
./chattering-v2 --lan          # also prints tokenized LAN/Tailscale URL
./chattering-v2 --port 7600    # custom port
```

Run all tests (unit, coordinator, all 5 adapters, live smoke, and headless Chromium E2E):

```bash
npm run test:v2
```

## Architecture

- **`v2/brain/` (The Brain):** Master Notebook (`node:sqlite` WAL + FTS5), strict monotonic `timeline_events` WebSocket hub (`afterSeq` catch-up), `AgentCoordinator` (idempotency, queue-below-running, parallel multi-model fan-out, merge, edit & branch, auto cross-agent handoff with honest receipts, approval routing), and read-only v1 history importer.
- **`v2/hands/` (The Hands):** Isolated per-person worker process over Node IPC. Holds workspace file operations, project memory loader (works for every AI), Linux `bwrap` kernel read-only sandboxing (`Just look`), and all 5 Translator Plugs (`agy`, `claude`, `codex`, `pi`, `muse`).
- **`v2/ui/` (The Interface):** Modular vanilla ES modules with zero bundler — Light, Dark, and Monochrome E-Ink themes, ONE single timeline, ONE reusable `ComposerController` (shared between the main chat and `Ctrl+K` file Ask), clickable approval cards, visual tree drawer, and side-by-side workspace file viewer.
