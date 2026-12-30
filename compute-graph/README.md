# Chattering Compute Graph — Vision

> A new chapter for Chattering: treating coding agents and harnesses not merely as conversational partners, but as programmable compute nodes orchestrated into a graph to produce finished, production-grade artifacts.

---

## The Shift: From Conversation Partner to Compute Component

Interactive conversational coding agents are remarkable for exploratory, piece-by-piece work. When you are thinking out loud, debugging an unfamiliar edge case, or sketching an idea, back-and-forth chat shines.

When the actual goal is to **produce a finished system or polished artifact** — a module, package, component, program, application, or substantial file — interactive chat becomes deeply inefficient in three dimensions at once:

- **Tokens:** Agents repeatedly rediscover the same codebase, re-read the same files, and burn context recovering from avoidable detours.
- **Wall-clock time:** Work happens sequentially inside a single thread instead of fanning out across specialized, parallel passes.
- **Human attention:** The user is pulled into micromanaging steps, policing quality, catching shortcuts, and simplifying bloated output. Interactive agents naturally gravitate toward the *minimum change the user might accept* rather than the best artifact that can be built.

This chapter introduces a different model: **harness orchestration as a compute graph.**

Because of how frontier models are trained and how market incentives shaped today's coding harnesses, we will often (though not always) still prompt each harness *as if it were in a conversation*. The difference is who owns the loop. **Chattering's orchestrator owns the graph:** it starts agents, stops them, curates and swaps their context, routes work across harnesses, runs parallel swarms, verifies results, and feeds structured outputs from one node into the next.

---

## Vision Before Implementation

Although excellence in implementation is genuinely crucial, execution without a clear vision only wastes resources and has no chance of ever becoming a masterpiece. Before launching execution, it is essential to articulate — with the utmost simplicity — the **core intuition, bet, or contribution** that justifies building this artifact at all.

The goal of this initial stage is **not** to iterate back and forth with the human to define the goal or conceptualize the system. Rather, the system leverages AI to reach clarity on its own, distilling two things down to their essence:

- **Why this creation is worth doing:** the exact reason, intuition, or bet that makes it genuinely valuable.
- **What must be gotten right:** the essential, load-bearing elements that must succeed for the whole endeavor to have any real chance of working.

This clarity is a hard gate. If it cannot be expressed with extreme clarity and simplicity, that is proof that the goal, system, or plan is not yet fully understood — and **implementation must not begin**.

---

## How Finished Artifacts Get Built

Whenever a task calls for building a real artifact rather than answering a quick interactive request, the compute graph enforces a disciplined sequence of stages rather than jumping straight to code:

### 1. Understand the True Goal
Gather context far and wide — from the prompt, the user's history and intent, the surrounding system, and the broader project or organization. Look past the literal surface wording to deduce the **ultimate, highest-value outcome** this endeavor is actually aiming for.

### 2. Ground Decisions in Today's Frontier Tools and AI Realities
Ensure the best and latest tools, libraries, and engineering approaches are considered — not stale defaults. Explicitly weigh trade-offs in the current landscape, grounded in up-to-date awareness of both the **extraordinary strengths** and the **jarring weaknesses** of modern AI models.

### 3. Reason from First Principles with Genuine Creativity
Do not settle for the common pattern, default architecture, or textbook tactic. Decompose the problem from first principles, think holistically, and actively search for and combine mechanisms in genuinely creative ways to find a cleaner, stronger design.

### 4. Top-Down Context Engineering & One-Shot Execution
Exploit true **1M-token context windows** and the fact that modern models, given complete and exact context, can write entire functions and files in one shot with remarkably few mistakes. Stop letting worker agents wander and rediscover the repository from scratch — or play telephone across chains of summarized handoffs. Operate from a **bird's-eye, top-down view**: feed raw ground truth and the exact specification each node needs so it can, ideally, one-shot its task.

### 5. Fast, Verifiable, AI-Aware Feedback Loops
Invest early in fast, distributed, and wise verification so iteration is rapid and truth is objective. Let deterministic checks and real execution be the ruthless critic — not agents burning tokens reviewing each other's prose. Design tests and checks specifically around AI strengths and weaknesses, reaching for static validation, executable modeling, formal verification (such as **Lean**), property-based or differential testing, and fast parallel harnesses wherever they buy real certainty.

### 6. Steal Like an Artist & Execute in Parallel
Search hard for prior art, best practices, and genuine masterpieces to learn from and emulate. Distill the strongest parts of what already exists, then execute implementation and exploration in a **parallel swarm** with high finesse, tight context discipline, and orchestration efficiency.

### 7. Deliver Complete, Simplified, Human-Respecting Work
Ship a finished, polished solution with serious investment in **simplification, documentation, and presentation**. Simplification is never used to hide flaws underneath — it exists to strip away accidental complexity, surface an insightful and sharply focused value proposition, and **protect human attention and bandwidth at all costs**.

---

## Product Shape Inside Chattering

### Triggering: Manual First, Automatic Later
The long-term goal is for Chattering to detect from *any* prompt when the user is really asking for the creation of a substantial artifact (a module, package, component, program, software system, or deliverable file) that deserves this full compute-graph workflow instead of an interactive minimal reply.

- **Phase 1 (Now):** Triggered **manually** by the user when kicking off a build-grade task.
- **Phase 2 (Later):** An **automatic detector** running on every prompt to recognize artifact-production work and route or offer the compute-graph pipeline seamlessly.

### Multi-Harness Foundation
Chattering already connects to multiple coding harnesses (**Pi**, **Claude Code**, **Codex**, **Antigravity**, **Muse**). The compute graph treats this as a first-class advantage: any node can run on whichever harness, model, and account best fits its role — live research, first-principles synthesis, 1M-context implementation, verification, or simplification. Matching exact capabilities matters in both directions: never starving a task of native tools it needs (such as live web search or repository access), and never over-provisioning a simple step with a heavyweight agent loop.

### Visibility & Control in the Chattering UI
Because the orchestrator runs a multi-stage, parallel process on the user's behalf, Chattering's interface needs a dedicated overview where the user can:

- See the running compute graph at a glance — active stages, parallel workers, completed artifacts, and verification status.
- Inspect any node's injected context, harness/model choice, outputs, and failures on demand without drowning in raw streaming chatter.
- Pause, redirect, edit assumptions (especially the deduced goal or architectural plan), or accept the finished deliverable.
