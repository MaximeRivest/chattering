# Chattering Compute Graph — Vision Gate & Architectural Contract

> **Hard Gate (per [`README.md`](file:///home/maxime/Projects/chattering/compute-graph/README.md)):** Before writing implementation code, state with extreme clarity and simplicity *why this creation is worth doing*, *what must be gotten right*, and the exact verified ground truth of Chattering's runtime. Every file path, dependency, capability, and limit below was verified directly against the repository and host environment.

---

## 1. Why This Is Worth Doing (The Core Bet)

Coding agents are strong **local executors** and poor **global orchestrators**.

When asked to build a finished system interactively, a coding agent wastes context re-discovering the codebase, works serially, suffers context degradation and premature completion on long runs, grades its own work leniently, and pushes scope control, verification, and simplification back onto the human. Even delegating from an LLM parent breaks down in practice — as seen live in Chattering (`Quiver v2`, `29b8ab65`), where an LLM orchestrator hit 3-minute MCP deadlines, ran 7 manual polling timers, hit transcript truncation walls, and lost state across server restarts.

**The bet:** Deterministic code owns the **DAG, ground-truth context compilation, capability matching, file ownership, durability, caching, and verification**. Coding harnesses (`agy`, `claude`, `codex`, `pi`, `muse`) become **ephemeral, clean-context compute nodes** — prompted conversationally where their training shines, but started, stopped, isolated, grounded, and verified by Chattering.

### Why Chattering's Existing Layers Don't Already Solve This

| Existing Layer | What It Already Does Well | Why It Cannot Be the Compute Graph |
| :--- | :--- | :--- |
| **`ai-programs.js` (FunctAI)** | Typed single-turn LLM calls, schema retries, `#programs` UI, human 👍/👎 ratings, statistical evals | Strictly tool-less (`TEXT_ONLY`; `agy-single-turn-hook.js --deny-tool` blocks all tools including `search_web`); no repo edits or shell loops |
| **`v2/brain/delegation-manager.js`** | Cross-harness child conversations across all 5 adapters | LLM-driven tree (hard-capped at 64 nodes, `UNIQUE(child_conversation_id)`), no multi-parent fan-in, no typed artifact ports, no caching |
| **`v2/brain/goal-manager.js`** | Isolated git worktrees, verifiers, cross-harness judges, quota failover, cross-pollination | Hard-coded to one evolutionary loop, 1 goal per conversation, in-memory loop (not a resumable DAG), 25 MB flattened-diff apply limit |
| **`compute-graph/` (New)** | **Lean, durable, content-addressed DAG** uniting 0-token mechanical nodes, tool-less FunctAI nodes, and capability-matched v2 harness nodes | **Reuses** `v2/hands/adapters/*`, `MasterNotebook`, `EventBus`, `project-memory.js`, `ai-programs.js`, `plan-limits`, and Trace Studio — zero parallel runtime |

---

## 2. The 5 Load-Bearing Elements (What Must Be Gotten Right)

If any one of these five beams fails, Compute Graph becomes slower, more expensive, or less reliable than interactive chat.

### 1. Deterministic Control Plane, CAS & Crash-Safe Resume
- **Plain-data DAG IR, not imperative workflow replay.** Graph definitions, runs, nodes, edges, and transitions live transactionally in SQLite (`v2-notebook.db`) with large payloads (>32 KB) spilled to hub-own content-addressed blobs on disk (`// hub-own:`). Zero external daemon, zero Temporal-style replay-versioning breaks.
- **Monadic subgraph expansion (dynamic DAG, deterministic validation):** You cannot know the $N$ module tasks before understanding the problem. The Planner node emits a typed subgraph manifest (`nodes[]`, `edges[]`, `write_allowlists[]`, `checks[]`); deterministic code validates acyclicity, disjoint file ownership, capability fit, dependency existence, and budget headroom (**loud refusal before spend**) before launching any worker.
- **Content-addressed caching (`interface ⊂ version ⊂ setup`) + early cutoff:** Every node key hashes `(canonical_input_digests, prompt_digest, setup_hash)`. Outputs are immutable once materialized; if an upstream rerun produces the same normalized contract/interface hash, unchanged downstream nodes skip at $0 cost.
- **Honest crash recovery & non-blocking arrival:** Server restarts mark in-flight nodes `interrupted` (resumable from the last committed CAS artifact), never `cancelled`. Downstream nodes start the moment their own parents settle — one slow worker never blocks unrelated branches.

### 2. Raw Ground-Truth Context Compilation & Clean Node Resets
- **Zero-dependency, cross-platform ground truth.** Chattering's root `package.json` has **zero npm dependencies** (plain Node `>=22.19`, plus `vendor/acorn` and `vendor/functai` and host tools `git`, `rg`, `bwrap`). The Context Harvester & Compiler must stay pure Node — never requiring native `tree-sitter` or `scip` binaries that break desktop installers:
  - Uses `git` file tree hashes + `rg` + `vendor/acorn` (for JS/TS symbol & export/import outlines) + lightweight outline/header extraction for other languages + `v2/protocol/project-memory.js` + `searchindex.js`/ColBERT + real `package.json`/CLI probing (so the planner knows *which* tools like `node`, `pytest`, `cargo`, `lean` actually exist in the target repo!).
- **No telephone game, no blind 1M dumping:** Empirical benchmarks (NoLiMa, Chroma *Context Rot*, Anthropic 2026) show coherent irrelevant code degrades reasoning well before 1M tokens. Treat 1M as *headroom* so nothing vital is amputated, while feeding each node **raw ground truth** (real files, real interfaces, real installed tools) rather than summaries-of-summaries across agents.
- **Realistic prefix-cache discipline (what CLI harnesses actually expose):** Chattering drives CLI harnesses, not raw provider HTTP headers — it cannot pass Anthropic `cache_control` or OpenAI `prompt_cache_key` flags directly. What Chattering *does* control is **byte-identical frozen leading prefixes** (no timestamps or run UUIDs in the prefix, enabling automatic provider prefix caching across parallel siblings) and **native session forking** (`claude`, `codex`, `pi`, `muse`).
- **Per-harness byte caps enforced mechanically:** Automatically respects `HARNESS_MAX_PROMPT_BYTES` (`agy`: 186 KB UTF-8 safe cap vs. 192 KB wire truncation), spilling oversized packs to workspace files and passing paths when routing to `agy`. Every DAG node starts with a clean context reset (no Context Anxiety) while keeping a short bounded local loop strictly for compiler/test feedback.

### 3. Verified Capability-Aware Routing (Zero Starvation, Zero Over-Provisioning)
Both **under-provisioning** (starving a node of native tools like live web search) and **over-provisioning** (spawning a heavy multi-turn agent loop or 12-node committee for a simple bounded task) degrade results.

Every node declares exact `needs`; `compute-graph/router.js` matches them mechanically against the **verified real capabilities** of Chattering's executors (and live `plan-limits-service.js` quota pools) — rejecting any `needs ⊄ provides` mismatch statically in `<1 ms` before spending a token:

| Executor | Live `web_search` | `look` (read-only) | `repo_write` + `shell` | `records_read` | `nativeFork` | Single-Prompt Cap | Verified Reality |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`mechanical`** (`compute-graph-ops.js`) | No | Yes | Controlled | Yes (hub) | N/A | None | 0 tokens, instant; pure Node `>=22.19` + `git`/`rg`/`acorn` |
| **`tool_less`** (`ai-programs.js`) | **No** (`--deny-tool`) | No | No | No | No | `agy` 186 KB | Zero tools by design — ONLY for self-contained formatting/classification (`cg_present`, Phase 2 `cg_prompt_detect`); supports `pi`/`agy`/`claude`/`codex`/Jev |
| **`agy`** (`adapters/agy.js`) | **Yes** (`search_web` in `look`) | Linux `bwrap` only | Yes | Yes (MCP) | **No** | **186 KB UTF-8** | Network stays open in `bwrap` `look`; spill packs >186 KB to files; neutralize `/commands` |
| **`claude`** (`adapters/claude.js`) | **Yes** (`WebSearch`/`WebFetch`) | `bwrap+plan` / `plan-mode` | Yes | Yes (MCP) | Yes | Full window | **Prereq fix:** `claude.js:511-528` currently prompts for human approval on `WebSearch`/`WebFetch` in `look` mode unless auto-approved |
| **`codex`** (`adapters/codex.js`) | **Yes** (`webSearch`) | `bwrap+ro` / `read-only` | Yes | Yes (MCP) | Yes | Full window | Supports `steer`; releases `app-server` on settle |
| **`pi`** (`adapters/pi.js`) | **No** (`read,grep,find,ls` in `look`) | `bwrap+tools` / ro-tools | Yes | Yes (ext) | Yes | Full window | Multi-provider catalog; `v2-context.ts` clean prefix; supports `steer` |
| **`muse`** (`adapters/muse.js`) | Runtime-checked | `bwrap-ro` / `sandbox-ro` | Yes | Yes (`sessionMcp`) | Yes | Full window | MSP v1 JSON-RPC; not in `single-turn.js` |

- **Adaptive graph sizing:** Simple, well-bounded modules take a tight 3-moment path (Plan → Execute → Verify); high-uncertainty systems unlock live frontier search, parallel fan-out, and simplification. Never force a 12-node pipeline onto every prompt.
- **Reliable structured output from harnesses:** Add one schema-validating tool `cg_submit_artifact(run_id, node_id, name, payload)` in `harness/terminal/chattering-mcp.js` (mirrored in a Pi extension). Validation runs **inside the tool call** while the harness is still live so schema mistakes self-heal immediately without brittle regex scraping of prose.

### 4. Safe Parallelism & Zero-Roleplay Verification
- **Disjoint ownership + runtime isolation + real git merge:**
  - Every parallel writer gets an enforced **disjoint `write_allowlist`** (hotspot root files like `package.json`, `policy.js`, or `server.js` allowlists belong exclusively to a dedicated post-merge integration node).
  - Parallel workers run in isolated per-account git worktrees (`v2/hands/compute-graph-ops.js`) with isolated port/tempdir env, incremental cleanup of obsolete worktrees, and real git merge/cherry-pick (removing `v2/hands/goals.js:248`'s 25 MB `git diff` ceiling).
- **Deterministic checks & real execution as the ruthless critic (zero review roleplay):**
  - Never chain LLM "reviewer" committees to debate prose. Run **real 0-token checks first**: build/typecheck, existing test suites, `disk-ratchet` / `policy` checks, property-based & deterministic simulation tests, plus whatever domain verifiers (`pytest`, `cargo test`, `lean`, etc.) the Ground-Truth Harvester detected in the target repo.
  - Only spawn a targeted fix node when a **real check fails**, handed the exact failing stderr / minimal counterexample.
  - For high-stakes builds where independent audit adds real signal (beyond mechanical tests), at most **one** fresh-context read-only verification pass (different model family when available, receiving ONLY the Default-FAIL contract, diff, and test outputs — never the builder's persuasive transcript).

### 5. Artifact-First Calm UI & Multi-Account Parity
- **Compute Graph Studio (`v2/ui/`, mirroring `v2/ui/trace-view.js`):**
  - Top bar: **Vision Card** (*core bet + what must be right*), **Default-FAIL Executable Check Matrix**, and live cost/time summary.
  - Main view: calm **Materialized Artifact DAG** (parallel shards and internal retry loops collapsed into clean macro-nodes; only failures auto-expand; light/dark/1-bit binary e-ink compliant using glyph + word + tone).
  - Click any node for full provenance: exact context manifest, chosen seat (`harness/account/model`) & `why_chosen`, CAS digest, diff, verification output, and one-click jump into its backing live v2 conversation + Trace Studio.
- **Chattering platform parity from Day 1:**
  - Routes mounted under `/api/v2/graphs/*` automatically inherit `policy.js` (`ROUTES: 'guest'` + `ACCOUNT_ROUTES: 'theirs'` for Lilly/second-account parity) and the single `EventBus` WebSocket.
  - Hub code in `compute-graph/` has **zero user-path `fs`/`child_process`** (100% `disk-ratchet` clean); all workspace, worktree, and shell verifier ops run in `v2/hands/compute-graph-ops.js` under the requester's OS account.
  - All new `v2/ui/*` assets registered in `server.js:26631-26642`.

---

## 3. The Lean Execution Flow (All 7 `README.md` Disciplines in 3–4 LLM Moments)

Instead of a 12-node telephone chain, deterministic code braces **3–4 sharp, high-context LLM moments**:

```text
  Prompt (Phase 1: manual /graph or composer button; Phase 2: tool_less FunctAI detector)
         │
         ▼
  [A] Ground-Truth Harvester  (0 tokens, <2 s — mechanical)
      Project memory + git/rg/acorn repo map + real installed deps/CLIs + live 5-harness capability & quota table
         │
         ▼
  [B] Unified Vision & Plan   (1 high-reasoning agent_node; native web_search ONLY if frontier/external grounding needed)
      Calls cg_submit_artifact("vision_plan", { core_bet, load_bearing, non_goals, checks[], tasks[], write_allowlists[] })
         │
         ▼
  [B+] Static Preflight Gate  (0 tokens, 1 ms — mechanical; + optional user pause/edit)
      Verifies: vision non-empty & falsifiable · needs ⊆ provides · prompt bytes ≤ cap · deps exist · disjoint write_allowlists · executable checks
      (Any mismatch returns an exact factual error in-turn — zero reviewer LLMs)
         │
         ▼
  [C] Context Packager → Parallel Worktree Execution → Merge & Integrate
      Mechanical Context Packager compiles byte-canonical shared prefix + exact target files/interfaces per task
      → 1–N parallel harness nodes (disjoint allowlists, local fast test loop)
      → Deterministic git merge + integration check
         │
         ▼
  [D] Real Verification → Targeted Repair (on failure only) → Simplify & Deliver
      Mechanical suite (tests, PBT/DST, repo-native checks) → fix only real failures with exact counterexamples
      → Optional 1 Simplifier pass (re-verified by mechanical suite) → tool_less FunctAI cg_present Delivery Brief
```

### Clean Module Seams in Chattering

- `compute-graph/` *(pure + hub-side, 0 user-path `fs`/`child_process` — `disk-ratchet` clean)*:
  - `schema.js` — DAG IR, JSON Schemas, acyclicity, disjoint ownership, static capability preflight (`needs ⊆ provides`).
  - `cas.js` — content-addressed keys (`interface ⊂ version ⊂ setup`), semantic early cutoff, blob spillover (>32 KB, `// hub-own:`).
  - `router.js` — live capability × model × quota router (built from `v2/hands/adapters/registry.js` + `plan-limits-service.js`), recording `why_chosen`.
  - `compiler.js` — deterministic top-down context pack builder (byte-canonical shared prefix + precision slice + `HARNESS_MAX_PROMPT_BYTES` enforcement).
  - `blueprint.js` — adaptive build-graph templates mapping `README.md`'s 7 disciplines onto the lean 3–4 stage flow.
  - `store.js` — SQLite migrations & CRUD inside `v2-notebook.db` + coalesced `EventBus` events.
  - `engine.js` — durable checkpointed scheduler (injectable clock/RNG/executor for DST), crash-safe `interrupted` resume, non-blocking fan-out/fan-in.
- `v2/hands/compute-graph-ops.js` *(loaded ONLY by `v2/hands/worker.js`, runs as requester's OS account)*:
  - Ground-truth harvester (git/rg/`vendor/acorn` outlines + installed CLI/dep probe), worktree pool/merge/prune, runtime-isolated verifier runner.
- `harness/terminal/chattering-mcp.js` (+ small Pi extension): adds `cg_submit_artifact` with in-turn JSON Schema validation.

---

## 4. Four Real Chattering v2 Prerequisites Found by Direct Inspection

We must fix these four verified codebase bottlenecks first (in Packet 0):

1. **90-second Hands IPC hard timeout** ([`account-manager.js:50,97-106`](file:///home/maxime/Projects/chattering/account-manager.js#L50-L106), [`v2/brain/v1-bridge.js:110,140`](file:///home/maxime/Projects/chattering/v2/brain/v1-bridge.js#L110-L140)): `createAccountHandsAdapter.call` ignores per-call timeouts and kills every worker op at 90 s — add explicit per-call `timeoutMs` / job handles so long verifiers and merges never fail at IPC.
2. **35 ms synchronous SQLite flush storm** ([`v2/brain/coordinator.js:25,661`](file:///home/maxime/Projects/chattering/v2/brain/coordinator.js#L25)): streaming 8–16 parallel nodes at `FLUSH_INTERVAL_MS = 35` saturates Node's main loop — add per-run `flushIntervalMs` (`250–350 ms` for unfocused background graph nodes) and spill blobs >32 KB out of `v2-notebook.db`.
3. **Claude `look` mode `WebSearch` approval hang** ([`v2/hands/adapters/claude.js:320,511-528`](file:///home/maxime/Projects/chattering/v2/hands/adapters/claude.js#L511-L528)): `WebSearch`/`WebFetch` currently pause for human approval in `look` mode — allow opt-in auto-approval of read-only/search tools in `look` mode so headless research nodes never stall.
4. **Worktree pruning & real git merge** (improving on [`v2/hands/goals.js:248`](file:///home/maxime/Projects/chattering/v2/hands/goals.js#L248)'s 25 MB `git diff` ceiling and accumulated refs) inside `v2/hands/compute-graph-ops.js`.

---

## 5. Explicit Trade-Offs & Non-Goals

### Trade-Offs We Are Choosing Explicitly
- **Plain-data DAG IR + SQLite journal** over imperative replay → zero versioning traps and zero external daemon, at the cost of expressing dynamic structure explicitly through validated subgraph manifests.
- **Zero-dep pure Node (`git` + `rg` + `vendor/acorn`)** over native `tree-sitter`/`scip` → ships cleanly across Windows/macOS/Linux with zero build toolchains; gives exact AST outlines for JS/TS and lightweight header/symbol maps for other languages (with optional enhancement if a repo already has language-specific tools installed).
- **Fewer high-context LLM stages + mechanical checks** over multi-agent review committees → drastically lower token cost, faster wall-clock time, and zero telephone-game distortion, relying on real execution and static contracts rather than prose debate.
- **Disjoint file-ownership allowlists** over unconstrained parallel editing → requires clean module partitioning upfront and serializing hotspot files into an integration node, in exchange for eliminating lockfile wars and silent merge breakage.
- **Manual trigger first (Phase 1), automatic prompt detector second (Phase 2)** → zero false-positive token spend on casual chat while we gather real rated examples in `#programs` to train/evaluate `cg_prompt_detect`.

### Non-Goals
- Not a peer-to-peer multi-agent chatroom or adversarial prose-review committee.
- Not a drag-and-drop workflow builder as the primary UX — the user writes a goal; Chattering compiles, runs, and summarizes the graph.
- Not a third parallel runtime duplicating `v2/hands/adapters/*`, `MasterNotebook`, or `EventBus`.
- Not dependent on uninstalled external toolchains (`quint`, `tree-sitter`, `scip`, `lean`) for Chattering's own runtime (while fully able to invoke whatever verifiers/provers exist inside a user's target project!).

---

## 6. Proof Bar & Implementation Order

Phase 1 is done only when it clears **two objective bars**:

1. **Zero-Dep Control-Plane Proof (Packet 0 — built *first*):**
   - **Executable State-Machine Invariants + Deterministic Simulation Testing (DST)** in pure `node:test` with seeded PRNG, virtual clock, and stub harnesses: **5,000+ chaotic fault-injected DAG runs** (crashes/restarts, rate limits, `agy` 186 KB caps, capability mismatches, cancellations, merge conflicts, stale/hit CAS early cutoff) completing in `<5 seconds` from reproducible 64-bit seeds with zero invariant violations.
2. **Real-World Dogfood Benchmark (after Packet 4):**
   - 3–5 concrete build tasks on real Chattering harnesses comparing **Interactive Chat** vs. **Compute Graph** on: executable contract pass rate, real defects, wall-clock time, total tokens, and human interventions — verified across desktop, phone, e-ink, and Lilly's second account.

### Tight Build Sequence
- **Packet 0 (Prerequisites + Pure Core + DST Harness):** Fix the 4 v2 prerequisites (`account-manager.js`/`v1-bridge.js` per-call timeout, `coordinator.js` `flushIntervalMs`, `claude.js` `look` read/search auto-approve); build pure `compute-graph/{schema,cas,router,engine}.js` + 5,000-seed DST verification suite.
- **Packet 1 (Hands Ops, Context Compiler & `cg_submit_artifact`):** Build `v2/hands/compute-graph-ops.js` (ground-truth harvester, worktree pool/merge/prune, isolated verifier runner), `compute-graph/compiler.js`, and in-turn schema-validated `cg_submit_artifact` in `chattering-mcp.js` (+ Pi extension).
- **Packet 2 (Lean Adaptive Blueprint & Tool-Less FunctAI Programs):** Build `compute-graph/blueprint.js` (adaptive 3–4 stage graphs + Default-FAIL contracts) and register strictly tool-less FunctAI programs (`cg_present`, and later `cg_prompt_detect`) in `ai-programs.js`.
- **Packet 3 (Durable Store & v2 Brain Integration):** `compute-graph/store.js` in `v2-notebook.db`, `/api/v2/graphs/*` routes in `v1-bridge.js` & `v2/brain/server.js`, `EventBus` events, crash-resume recovery, and multi-account (`accounts-e2e` / `policy` / `disk-ratchet`) tests.
- **Packet 4 (Compute Graph Studio UI & Manual Trigger):** Composer `/graph` + button trigger and Artifact-first Studio in `v2/ui/` (registered in `server.js:26631-26642`, light/dark/1-bit e-ink, click-any-node provenance drawer + jump to live v2 conversation / Trace Studio).
