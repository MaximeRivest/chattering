# 27 — Memory pyramid: accumulate facts, regenerate prose

Project memory today is one big batch job behind one button. It rereads every
message on every rebuild, its overview depends on whether the user distilled
notes, and one failure loses the whole build. This design replaces the batch
with a pyramid: small immutable assets built once per conversation, and
project-level documents regenerated fresh from the whole span.

## The core principle

**Prose rots when it accumulates. Facts do not.**

- A model that edits its own previous summary appends corrections, hedges
  ("but no longer…"), and overweights recent work. The output drifts.
- A model that reads dated, immutable facts from the whole project span and
  writes one snapshot in one pass produces clean prose every time.

The proof is in the current pipeline: `intent.md` is the strongest document
because it already follows this shape — select immutable quotes, then
synthesize once from all of them. `overview.md` is the weakest because it
summarizes summaries (notes), twice removed from the source.

Two hard rules follow:

1. **Leaves accumulate.** A finished conversation is extracted once and the
   result is cached forever. Extraction produces typed facts, not summaries.
2. **Documents never update. They regenerate.** Every project document is a
   pure function of all current leaves. A synthesis pass never reads the
   previous version of its own output.

## The pyramid

```text
layer 2    deep intent · environment · status · overview · work (agent scouting log)
              ▲              ▲            ▲         ▲        ▲
layer 1.5  global weighing (intent tiers + work/trial triage) (incremental, cached)
              ▲                                              ▲
layer 1    intent quotes · env facts · problems · abstract · work/attempts/mistakes
              ▲              ▲            ▲         ▲        ▲
layer 0    raw transcript (immutable once settled; marathon checkpoints on long runs)
```

### Layer 0 — raw transcripts

Unchanged. The cached conversation JSON is the source of truth. Its existing
`memoryHash` fingerprints dialogue (user + assistant) while `toolsHash`
fingerprints tool/abort/dialogue activity independently.

### Layer 1 — the leaf: one extraction per conversation

One background job per settled conversation (or live marathon checkpoint once a
still-open chat crosses +150 tool calls after >=10 minutes) produces one leaf
file. The leaf is JSON, small, dated, and typed.

Extraction uses **two independently versioned calls** (`v = 2` for dialogue,
`toolsV = 3` for tools/work), split by channel so judgment work and empirical
execution extraction never share one prompt — and upgrading the tools/work lane
or checkpointing a marathon run never re-runs `memory_dialogue` or perturbs
human intent:

| Call | Reads | Produces |
| --- | --- | --- |
| dialogue (human convs only) | user messages + the assistant message before each + final assistant reply (for abstract only, never selectable as intent) + short **project primer** | `abstract`: one honest narrative paragraph · `intent`: selected quotes with kind, **force**, **situation**, confidence, reason |
| tools (human + delegated/goal convs) | full-span deterministic compressed **activity spine** (`memory-pyramid.js`: coalesces read/poll bursts and repeated same-file edits; preserves every phase, error, abort, substantive command, user correction, and assistant conclusion — zero middle amputation) | `environment`: dated setup facts · `problems`: open/resolved records · `work`: `{ summary, attempts, mistakes }` (descriptive, dated, never prescriptive) |

Leaf shape:

```json
{
  "key": "<session key>",
  "memoryHash": "<version this leaf was built from>",
  "builtAt": 0,
  "span": { "firstTs": "...", "lastTs": "..." },
  "abstract": "...",
  "intent": [{ "messageIndex": 12, "kind": "principle", "confidence": 0.9,
               "reason": "...", "user": "verbatim quote", "assistantBefore": "clipped" }],
  "environment": [{ "ts": "...", "type": "command", "fact": "..." }],
  "problems": [{ "ts": "...", "state": "open|resolved", "fact": "..." }]
}
```

Rules:

- Leaves live under `~/.cache/chattering/memory-leaves/<session-key>.json`.
- Leaves are keyed by **conversation, not project**. Project folds regroup
  conversations; the leaves follow without any rebuild.
- The project primer is context for weighing only — quotes stay verbatim
  facts, so primer drift cannot rot the evidence. A leaf is never rebuilt
  because documents changed.
- A version bump (`LEAF_VERSION`) marks all older leaves stale, so quality
  upgrades roll out through the normal backfill.
- A leaf is stale only when `memoryHash` moved (the conversation grew). Then
  the leaf is re-extracted whole. Old, settled conversations never re-run.
- One conversation = one model call (all four lanes in one strict-JSON
  response). Measured cost: ~10–40k input tokens per conversation.
- Notes are **out of the memory path**. They remain a human-readable artifact
  built on demand, but no document depends on their existence.

### Layer 1.5 — global weighing of intent quotes

Per-conversation classifiers cannot compare across sessions; alone they
over-select and cannot tell a momentary reaction from a durable drive. One
cheap pass reads **all** candidate quotes together (clipped, ~900 chars each)
and assigns every quote a tier:

| Tier | Meaning | In synthesis |
| --- | --- | --- |
| `core` | deep drive, forceful or returned to repeatedly | dominates |
| `standing` | durable direction never revoked | full weight |
| `pattern` | weak alone, clearly repeated preference | supporting |
| `superseded` | real direction later replaced (note names the replacement) | history: feeds "evolution", clipped |
| `one-off` | momentary reaction, no durable signal | **dropped before synthesis** |

When the quote set exceeds one context, chronological sections are weighed in
parallel and a final merge pass over the one-line assignments restores global
consistency. The weighing result is cached with the intent lane hash and in
the pyramid inputs snapshot.

### Layer 2 — documents: fresh full-span synthesis

Five documents, stored under `~/notes/chattering/projects/<slug>/`. Each is one
synthesis pass over one lane, across all leaves of the project, ordered by date:

| Document | Input | Synthesis rule |
| --- | --- | --- |
| `intent.md` (+ `intent-atoms.md`) | Stage-0 cleaned quotes (real leaf `force`/`situation` + optional leaf-extracted `point`/`anchor`, stripped wrappers, fork-deduped, auto-factored Standing Mantras) → Layer 1.5 global weighing (`tiers`) → **Intent Pyramid v3**: anchored thematic taxonomy (`intent_taxonomy`) → Level-1 distilled atoms (`intent_atoms`, cached by content `fp`) → per-pillar Level-2 synthesis (`intent_pillar`, skipped when `pillarInputHash` unchanged; raw excerpts included for `core-drive` items) → deterministic anti-drift verification gate → Level-3 executive apex (`intent_apex`) | **Zoom 2 Compact Pyramid** written to `intent.md` (Executive Apex + Standing Mantras + Pillar Map + thematic pillars with `[hard]` commitments, compacted `[YYYY-MM sid#msg]` citations, Evolution, Non-goals, and verified verbatim signature quotes; preserves human creation seed). **Zoom 3 Grouped Atom Ledger** written to `intent-atoms.md` (auto-indexed by FTS5 & semantic search, excluded from Turn 1). `v2/protocol/project-memory.js` automatically projects Zoom 2 → **Zoom 1 Ultra-Dense Brief** in `core` profile (subagents/goals) when >24K chars or on tiny context windows. Anti-drift guards: (1) raw quotes stay on leaves; (2) touched pillars regenerate fresh from all dated atoms, never editing prior prose; (3) anchored taxonomy with hysteresis rediscovers fresh only on `forceTaxonomy`, ≥5 `_unfit` atoms, or ≥20% (+≥25) growth; (4) `superseded` atoms feed Evolution only; (5) deterministic post-synthesis gate strips hallucinated citations, verifies verbatim quotes, and guarantees zero core-drive silent omission. |
| `environment.md` | all `environment` facts | newest evidence wins; unresolved conflicts go to cautions; never output secret values |
| `status.md` | all `problems` facts + the 12 newest sessions sorted by latest activity (`lastTs`), pairing `Dialogue` (`abstract`) and `Observed work` (`work.summary`) per session | snapshot of open items and recent focus; reconciles tool-completed work and `[subagent]` runs against dialogue abstracts; resolved items disappear |
| `overview.md` | all human-dialogue narrative abstracts on the full timeline | compact honest identity ("prototype / experiment / daily tool / product"), purpose, and chronological evolution arc (without duplicating Vision/Outcomes/Principles/Non-goals owned by `intent.md`); also discovers epic candidates |
| `work.md` | weighed `attempts` + `mistakes` (Layer 1.5 `work_weigh` chunks bounded by both tokens and `WORK_WEIGH_MAX_ITEMS = 80`, content-fingerprinted `workTiers` cache, surviving-only `work_weigh_changes` delta pass with dates) + newest `work.summary`s (sorted by `lastTs`) | short, dense, **explicitly non-authoritative** scouting log of what prior agents built, tried, observed, and got wrong (dated, conditional, linked by short session id; never prescriptive rules; never fed back into `intent` or `projectPrimerFor`; lowest core truncation priority and hard-capped in `project-memory.js`) |

All synthesis prompts share three honesty rules: say what the project truly
is; newer direction supersedes older only when clearly replaced — unrevoked
directions still stand; never hedge or average conflicting evidence into
vague prose.

Rules:

- A synthesis pass reads facts and quotes only — never a previous document.
- All passes fit in one call on normal projects (measured: 20–80k tokens).
  When a project exceeds the budget, keep the existing map-reduce
  (partials + merge), and cap `intent` input by confidence before splitting.
- Epic candidate discovery moves into the overview pass (it already reads the
  full timeline of abstracts, which is what candidate discovery needs).

## Triggers: no buttons

The pyramid maintains itself. All jobs appear in the jobs drawer.

1. **Settle → extract.** A conversation with no file change for ~10 minutes
   (and not currently open in an active agent) queues a leaf extraction.
   Concurrency 2. Failures retry with backoff and affect only that leaf.
2. **Leaves changed → regenerate, debounced.** When one or more leaves of a
   project changed, queue a document regeneration for that project, debounced
   (~30 minutes, and immediately when the user opens the project view or
   starts a conversation there). Regeneration skips lanes whose input set is
   unchanged — each document stores the hash of its input leaf set.
3. **Backfill, once.** Old projects run a resumable queue over all sessions
   without a current leaf, oldest first, low concurrency, pausable. Documents
   regenerate once at the end, then follow rule 2. Interrupting the backfill
   loses nothing: finished leaves stay.

Freshness becomes exact and cheap:

- leaf fresh ⇔ `leaf.memoryHash == entry.memoryHash`
- document fresh ⇔ `doc.inputHash == hash(sorted leaf hashes of its lane)`

## Cost model (measured on real projects, 2026-08)

- Extraction: ~0.8k tokens per user message → 10–40k per conversation, once.
- Regeneration: 20–80k tokens per document set on normal projects.
- The old pipeline reclassified everything each build: Chattering ~487k tokens
  per press; a 249-session project ~4.8M tokens per press. Under the pyramid
  the same press costs one regeneration, and daily upkeep is a trickle of
  per-conversation extractions.
- Target users hold subscriptions: the binding constraints are rate limits
  and latency, not token price. Small spread-out jobs fit; giant batches do
  not.

## Trust interaction

Regenerated documents are new machine text: any vouch on them goes stale, as
the trust model already requires (design/24). Verbatim intent quotes keep
their human origin visible. The human-written `intent.md` seed from project
creation is preserved as a pinned, vouched preamble section that synthesis
includes verbatim and never rewrites.

## Migration (done)

1. The four document files kept their paths; readers did not change.
2. Leaves were seeded from the old `inputs.json` snapshots (intent lane,
   zero model calls); the v2 backfill replaced them with full leaves.
3. The old whole-project pipeline (profile build, whole-project intent
   classification, `project-memory` job, `/api/project/memory/build`) is
   **removed**. The pyramid is the only memory pipeline.
4. `project-distill` (notes batch) remains as a notes feature outside the
   memory path.

## Epics are recursive projects

An epic owns a session subset, so the same regeneration core
(`regenerateDocsCore`) builds the same four documents per epic under
`~/notes/chattering/epics/<id>-mem/`. The epic panel mirrors the project panel:
hero conversation gantt, identity + summary, four document buttons, and a
reviewed conversation start whose context bundles the project map plus the
epic memory (`include.epicMemory`).

## The project panel (redesigned)

Top to bottom: header (name, folds), hero mini-gantt of every conversation
(the way to a conversation), honest identity + summary, four document
buttons, one compact memory status line (backfill / regenerate only when
needed), epics + discovered candidates, and one `+ new conversation` button.
Starts from the panel are always reviewed; the quick unreviewed start lives
on the transcript's + button.

## Edge cases

- **Empty or tiny project:** documents regenerate from whatever leaves exist;
  one conversation is enough for a first snapshot.
- **Huge conversation:** the extractor clips per message exactly as today
  (user 12k chars, assistant-before 6k) and splits into groups when needed;
  the leaf merges the groups' selections.
- **Model returns bad JSON:** the leaf job fails alone and retries; documents
  keep their last good version, labeled stale.
- **Secrets:** the environment lane keeps the existing rule — methods,
  variable names, and locations only; never values.
- **Folds and renames:** leaves are project-independent; regeneration groups
  leaves by the current fold mapping at synthesis time.

## API sketch

```text
GET  /api/memory/leaf?id=<key>          → one leaf (debug/inspection)
GET  /api/project/memory?name=…         → document manifest + per-lane freshness
POST /api/project/memory/regenerate     → { project } queue regeneration now
POST /api/memory/backfill               → { project } start/resume leaf backfill
```

Job types: `memory-extract` (one conversation), `memory-docs` (one project),
`memory-backfill` (one project, resumable). The existing `project-memory` job
type is retired after migration.
