import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

let cgArtifacts: any = null;
try {
  const req = createRequire(import.meta.url);
  cgArtifacts = req(join(dirname(fileURLToPath(import.meta.url)), "..", "compute-graph", "artifacts.js"));
} catch {}

// Universal Cross-Harness Delegation tools for Pi inside Chattering v2.
// Talks to the exact same /api/v2/delegations/* HTTP API as chattering-mcp.js
// so Pi can delegate to Antigravity, Claude Code, Codex, Muse, or Pi — and all
// delegated runs appear in the same MasterNotebook delegation graph.

const port = () => Number(process.env.CHATTERING_PORT || process.env.PORT || 7433);
const token = () => {
  if (process.env.CHATTERING_TOKEN) return process.env.CHATTERING_TOKEN;
  if (process.env.CHATTERING_TOKEN_FILE) {
    try { return readFileSync(process.env.CHATTERING_TOKEN_FILE, "utf8").trim(); } catch {}
  }
  try { return readFileSync(join(homedir(), ".cache", "chattering", "lan-token"), "utf8").trim(); } catch { return ""; }
};

function authHeaders(json = false): Record<string, string> {
  const h: Record<string, string> = {};
  if (json) h["Content-Type"] = "application/json";
  const tok = token();
  if (tok) h.Authorization = "Bearer " + tok;
  return h;
}

function parentContext(ctx: any) {
  return {
    parentConversationId: process.env.CHATTERING_CONV_ID || undefined,
    parentNodeId: process.env.CHATTERING_NODE_ID || undefined,
    parentAgentId: process.env.CHATTERING_AGENT_ID || "pi",
    parentAccessMode: process.env.CHATTERING_ACCESS_MODE || undefined,
    session: process.env.CHATTERING_SESSION || ctx?.sessionManager?.getSessionFile?.() || undefined,
  };
}

async function apiJson(method: string, urlPath: string, body: any = null, signal?: AbortSignal) {
  const res = await fetch(`http://127.0.0.1:${port()}${urlPath}`, {
    method,
    headers: authHeaders(body != null),
    body: body != null ? JSON.stringify(body) : undefined,
    signal,
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.text || `HTTP ${res.status}`);
  return data;
}

function formatAgoBrief(isoTs?: string | null): string {
  if (!isoTs) return "";
  const ms = Date.parse(isoTs);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s ago`;
  return `${Math.floor(min / 60)}h ago`;
}

function formatBrief(d: any): string {
  if (!d) return "";
  const st = d.stats || {};
  const lines = [
    `Delegation ${d.id}: "${d.title}"${d.role ? ` [${d.role}]` : ""}`,
    `  Harness: ${d.agentId}${d.modelLabel && d.modelLabel !== d.agentId ? ` (${d.modelLabel})` : ""} · account:${d.accountId || "default"} · effort:${d.effort} · access:${d.accessMode}`,
    `  Status: ${d.status} · review:${d.review}${d.paused ? " · PAUSED" : ""} · depth:${d.depth} · conv:v2:${d.childConversationId}`,
  ];
  const workParts: string[] = [];
  if (st.toolCount || st.filesTouchedCount) {
    workParts.push(`${st.toolCount || 0} tools · ${st.filesTouchedCount || 0} files touched`);
  }
  if (st.outputChars) {
    workParts.push(`output: ${Number(st.outputChars).toLocaleString("en-US")} chars${st.thinkingChars ? ` (thinking: ${Number(st.thinkingChars).toLocaleString("en-US")} chars)` : ""}`);
  }
  if (d.status === "running" && st.lastActivityAt) {
    const ago = formatAgoBrief(st.lastActivityAt);
    if (ago) workParts.push(`last activity: ${ago}`);
  }
  if (st.activeTool && st.activeTool.name) {
    workParts.push(`active tool: ${st.activeTool.name}${st.activeTool.summary ? ` (${st.activeTool.summary})` : ""}`);
  }
  if (workParts.length) lines.push(`  Work: ${workParts.join(" · ")}`);
  if (st.pendingApprovalCount) {
    lines.push(`  Waiting for user approval (${st.pendingApprovalCount}): ${(st.pendingApprovals || []).map((a: any) => a.subject).join("; ")}`);
  }
  if (d.errorText) lines.push(`  Error: ${d.errorText}`);
  if (d.status === "running" && st.outputChars > 600 && st.latestTail) {
    lines.push(`  Latest output (tail of ${Number(st.outputChars).toLocaleString("en-US")} chars):\n${st.latestTail}`);
  } else if (d.resultSummary) {
    lines.push(`  Result:\n${d.resultSummary}`);
    if (st.outputChars && st.outputChars > d.resultSummary.length) {
      lines.push(`  [Summary truncated at ${d.resultSummary.length.toLocaleString("en-US")} of ${Number(st.outputChars).toLocaleString("en-US")} chars — call delegate_read(id="${d.id}", tail=1, include_tools=false) to read in full]`);
    }
  }
  return lines.join("\n");
}

export default function v2Delegation(pi: ExtensionAPI) {
  pi.registerTool({
    name: "delegate_agents",
    label: "delegate_agents",
    description: "List all available AI harnesses (agy/Antigravity, claude/Claude Code, codex, pi, muse), accounts, models (grouped by provider for multi-provider harnesses like pi), and access modes you can delegate to in Chattering. Pass provider or filter to inspect matching models.",
    promptSnippet: "List available AI harnesses (Antigravity, Claude Code, Codex, Pi, Muse) and their models for delegation",
    parameters: Type.Object({
      refresh: Type.Optional(Type.Boolean()),
      provider: Type.Optional(Type.String({ description: "Optional provider name/prefix to filter models (e.g. openai-codex, claude-code)" })),
      filter: Type.Optional(Type.String({ description: "Optional case-insensitive substring filter on model id, label, or provider" })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const qs = new URLSearchParams();
      if (ctx?.cwd) qs.set("cwd", ctx.cwd);
      if (params.refresh) qs.set("refresh", "1");
      if (params.provider) qs.set("provider", params.provider);
      if (params.filter) qs.set("filter", params.filter);
      const data = await apiJson("GET", `/api/v2/delegations/agents?${qs}`, null, signal);
      const agents = Array.isArray(data.agents) ? data.agents : [];
      const favorites = Array.isArray(data.favorites) ? data.favorites : [];
      const favBlock = favorites.length
        ? "Favorite delegation models (use favorite=N or top_n=N in delegate):\n"
          + favorites.map((f: any) => {
            const acct = f.account && f.account !== "default" ? `:${f.account}` : "";
            const lbl = f.label ? ` — ${f.label}` : "";
            return `  #${f.rank}: ${f.agent}${acct} · ${f.model} (effort: ${f.effort || "normal"})${lbl}`;
          }).join("\n") + "\n\n"
        : "Favorite delegation models: (none configured yet — user can set them in Settings → Delegation favorites)\n\n";
      const text = favBlock + (agents.map((a: any) => {
        const status = a.available ? "available" : `unavailable (${a.unavailableReason || "not installed"})`;
        const quota = a.quota && a.quota.label ? ` · quota: ${a.quota.label}` : "";
        const total = Number(a.totalModels || (a.models ? a.models.length : 0));
        const providers = Array.isArray(a.providers) ? a.providers : [];
        const out = [`- ${a.agentId}${a.account && a.account !== "default" ? ` (account:${a.account})` : ""} [${status}]${quota}`];
        if (a.defaultModelId) out.push(`    default: ${a.defaultModelId}`);
        if (a.filtered) {
          const models = (a.models || []).map((m: any) => m.id).join(", ");
          out.push(`    matching models (${(a.models || []).length}/${total}): ${models || "(none)"}`);
        } else if (providers.length > 1) {
          out.push(`    providers (${total} models across ${providers.length} providers; pass provider/filter to list all):`);
          for (const p of providers) {
            const more = p.count > p.sample.length ? ` (+${p.count - p.sample.length} more)` : "";
            out.push(`      - ${p.provider} (${p.count}): ${p.sample.join(", ")}${more}`);
          }
        } else if (a.models && a.models.length) {
          const models = (a.models || []).slice(0, 12).map((m: any) => m.id).join(", ");
          const rest = Math.max(0, total - Math.min(12, a.models.length));
          out.push(`    models: ${models}${rest > 0 ? ` (+${rest} more)` : ""}`);
        }
        return out.join("\n");
      }).join("\n") || "No AI harnesses discovered.");
      return { content: [{ type: "text" as const, text }], details: data };
    },
  });

  pi.registerTool({
    name: "delegate",
    label: "delegate",
    description: "Delegate a task to ANY AI harness and model (agy, claude, codex, pi, muse) as a durable, live, user-inspectable child conversation in Chattering. ALWAYS runs detached by default (wait=false) AND automatically wakes you up with a callback message when finished — no need to call delegate_wait. Use favorite=1 for the user's #1 favorite model, or top_n=3 to fan out in parallel to their top 3 favorite models. Core project memory is auto-injected by default (project_memory=\"core\").",
    promptSnippet: "Delegate a task to any AI harness (detached + auto-wakeup on completion; supports favorite=N / top_n=N)",
    promptGuidelines: [
      "Use delegate_agents to see favorite delegation models and available harnesses/models. Use delegate (detached by default; Chattering automatically wakes you up when finished — do not block with delegate_wait unless explicitly needed). Pass favorite=1 for the #1 favorite model or top_n=N to fan out to the top N favorites.",
    ],
    parameters: Type.Object({
      title: Type.String(),
      prompt: Type.String(),
      role: Type.Optional(Type.String()),
      favorite: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      top_n: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
      agent: Type.Optional(Type.String()),
      account: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      effort: Type.Optional(StringEnum(["quick", "normal", "deep", "max"] as const)),
      access_mode: Type.Optional(StringEnum(["look", "ask", "full"] as const)),
      cwd: Type.Optional(Type.String()),
      node_id: Type.Optional(Type.String({ description: "Optional remote compute node id (shorthand for execution_target={ kind: 'remote-node', nodeId })" })),
      execution_target: Type.Optional(Type.Object({
        kind: StringEnum(["local", "project-env", "remote-node"] as const),
        nodeId: Type.Optional(Type.String()),
        envId: Type.Optional(Type.String()),
        workspaceId: Type.Optional(Type.String()),
        projectPath: Type.Optional(Type.String()),
        cwd: Type.Optional(Type.String()),
      })),
      project_memory: Type.Optional(StringEnum(["core", "full", "none"] as const)),
      notify: Type.Optional(StringEnum(["batch", "each", "none"] as const)),
      wait: Type.Optional(Type.Boolean()),
      timeout_sec: Type.Optional(Type.Integer({ minimum: 5, maximum: 1800 })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const data = await apiJson("POST", "/api/v2/delegations", {
        ...parentContext(ctx),
        title: params.title,
        role: params.role || "",
        prompt: params.prompt,
        ...(params.favorite != null ? { favorite: params.favorite } : {}),
        ...(params.top_n != null ? { top_n: params.top_n } : {}),
        ...(params.notify != null ? { notify: params.notify } : {}),
        agent: params.agent || "",
        account: params.account || "",
        model: params.model || null,
        effort: params.effort || "normal",
        access_mode: params.access_mode || "",
        cwd: params.cwd || ctx?.cwd || undefined,
        ...(params.execution_target ? { executionTarget: params.execution_target } : {}),
        ...(params.node_id ? { nodeId: params.node_id } : {}),
        ...(params.project_memory !== undefined ? { project_memory: params.project_memory } : {}),
        wait: Boolean(params.wait),
        timeoutSec: params.timeout_sec,
      }, signal);
      if (Array.isArray(data.delegations) && data.delegations.length > 1) {
        const notifyNote = data.notifyParent === "none"
          ? "silent (notify=none)"
          : (data.notifyParent === "each" ? "you will be woken up automatically as each finishes" : "you will be woken up automatically once all finish");
        const text = `Launched ${data.delegations.length} parallel favorite delegations (${notifyNote}):\n\n`
          + data.delegations.map(formatBrief).join("\n\n");
        return { content: [{ type: "text" as const, text }], details: data };
      }
      const notifyNote = params.notify === "none"
        ? "call delegate_status to monitor"
        : "you will be woken up automatically when it finishes — no need to wait";
      const head = data.waited
        ? (data.timedOut ? "Delegated subagent is still running (wait timed out):" : "Delegated subagent finished:")
        : `Delegated subagent launched in background (${notifyNote}):`;
      return { content: [{ type: "text" as const, text: head + "\n" + formatBrief(data.delegation) }], details: data };
    },
  });

  pi.registerTool({
    name: "delegate_status",
    label: "delegate_status",
    description: "Inspect live status and full delegation graph for this conversation (or a specific delegation id).",
    parameters: Type.Object({ id: Type.Optional(Type.String()) }),
    async execute(_id, params, signal, _update, ctx) {
      if (params.id) {
        const data = await apiJson("GET", `/api/v2/delegations/${encodeURIComponent(params.id)}`, null, signal);
        return { content: [{ type: "text" as const, text: formatBrief(data.delegation) + (data.text ? "\n\n" + data.text : "") }], details: data };
      }
      const pctx = parentContext(ctx);
      const qs = new URLSearchParams();
      if (pctx.parentConversationId) qs.set("conversationId", pctx.parentConversationId);
      if (pctx.session) qs.set("session", pctx.session);
      const data = await apiJson("GET", `/api/v2/delegations?${qs}`, null, signal);
      return { content: [{ type: "text" as const, text: data.text || "No delegations found." }], details: data };
    },
  });

  pi.registerTool({
    name: "delegate_wait",
    label: "delegate_wait",
    description: "Wait (event-driven) for one or all delegated subagents to complete.",
    parameters: Type.Object({
      ids: Type.Optional(Type.Array(Type.String())),
      mode: Type.Optional(StringEnum(["all", "any"] as const)),
      timeout_sec: Type.Optional(Type.Integer({ minimum: 1, maximum: 1800 })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const data = await apiJson("POST", "/api/v2/delegations/wait", {
        ...parentContext(ctx),
        ids: params.ids || [],
        mode: params.mode || "all",
        timeoutSec: params.timeout_sec,
      }, signal);
      const list = Array.isArray(data.delegations) ? data.delegations : [];
      const text = list.length
        ? (data.timedOut ? "Still running (wait checkpoint reached — call delegate_wait again to continue waiting):\n\n" : "Wait complete:\n\n") + list.map(formatBrief).join("\n\n")
        : "No matching delegations to wait for.";
      return { content: [{ type: "text" as const, text }], details: data };
    },
  });

  pi.registerTool({
    name: "delegate_send",
    label: "delegate_send",
    description: "Send a follow-up turn to an existing delegated subagent conversation.",
    parameters: Type.Object({
      id: Type.String(),
      message: Type.String(),
      agent: Type.Optional(Type.String()),
      account: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      effort: Type.Optional(StringEnum(["quick", "normal", "deep", "max"] as const)),
      wait: Type.Optional(Type.Boolean()),
      timeout_sec: Type.Optional(Type.Integer({ minimum: 5, maximum: 1800 })),
    }),
    async execute(_id, params, signal) {
      const data = await apiJson("POST", `/api/v2/delegations/${encodeURIComponent(params.id)}/send`, {
        message: params.message,
        agent: params.agent || "",
        account: params.account || "",
        model: params.model || null,
        effort: params.effort || "",
        wait: Boolean(params.wait),
        timeoutSec: params.timeout_sec,
      }, signal);
      return { content: [{ type: "text" as const, text: formatBrief(data.delegation) }], details: data };
    },
  });

  pi.registerTool({
    name: "delegate_read",
    label: "delegate_read",
    description: "Read full turns, tool calls, diffs, and outputs of a delegated subagent conversation. Supports offset/max_chars paging for arbitrarily long outputs.",
    parameters: Type.Object({
      id: Type.String(),
      include_tools: Type.Optional(Type.Boolean()),
      tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset into the formatted transcript for reading subsequent chunks" })),
      max_chars: Type.Optional(Type.Integer({ minimum: 1000, maximum: 200000, description: "Max characters per chunk (default 40000)" })),
    }),
    async execute(_id, params, signal) {
      const qs = new URLSearchParams();
      if (params.include_tools === false) qs.set("includeTools", "0");
      if (params.tail != null) qs.set("tail", String(params.tail));
      if (params.offset != null) qs.set("offset", String(params.offset));
      if (params.max_chars != null) qs.set("maxChars", String(params.max_chars));
      const data = await apiJson("GET", `/api/v2/delegations/${encodeURIComponent(params.id)}/transcript?${qs}`, null, signal);
      return { content: [{ type: "text" as const, text: data.text || JSON.stringify(data, null, 2) }], details: data };
    },
  });

  pi.registerTool({
    name: "delegate_control",
    label: "delegate_control",
    description: "Cancel a delegated subtree or pause/resume new descendants.",
    parameters: Type.Object({
      id: Type.String(),
      action: StringEnum(["cancel", "pause", "resume"] as const),
    }),
    async execute(_id, params, signal) {
      const data = await apiJson("POST", `/api/v2/delegations/${encodeURIComponent(params.id)}/control`, {
        action: params.action,
      }, signal);
      return { content: [{ type: "text" as const, text: `Action "${params.action}" applied.\n` + formatBrief(data.delegation) }], details: data };
    },
  });

  pi.registerTool({
    name: "delegate_review",
    label: "delegate_review",
    description: "Record parent review decision (accepted or rejected) on a delegation after verifying its evidence.",
    parameters: Type.Object({
      id: Type.String(),
      review: StringEnum(["accepted", "rejected"] as const),
      note: Type.Optional(Type.String()),
    }),
    async execute(_id, params, signal) {
      const data = await apiJson("POST", `/api/v2/delegations/${encodeURIComponent(params.id)}/review`, {
        review: params.review,
        note: params.note || "",
      }, signal);
      return { content: [{ type: "text" as const, text: `Review recorded: ${params.review}.\n` + formatBrief(data.delegation) }], details: data };
    },
  });

  pi.registerTool({
    name: "goal_get",
    label: "goal_get",
    description: "Inspect the active Chattering Universal Goal / Autoresearch loop for this conversation (objective, current Champion, metric target, budgets, and Cross-Pollination Digest).",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _update, ctx) {
      const pctx = parentContext(ctx);
      const qs = new URLSearchParams();
      if (pctx.parentConversationId) qs.set("conversationId", pctx.parentConversationId);
      if (pctx.session) qs.set("session", pctx.session);
      const data = await apiJson("GET", `/api/v2/goals/context?${qs}`, null, signal);
      return { content: [{ type: "text" as const, text: data.text || "No active Chattering goal." }], details: data };
    },
  });

  pi.registerTool({
    name: "goal_progress",
    label: "goal_progress",
    description: "Report your current hypothesis, progress, next steps, and distilled key insight to Chattering's Goal Ledger so peer harnesses can cross-pollinate from your findings.",
    parameters: Type.Object({
      hypothesis: Type.Optional(Type.String()),
      key_insight: Type.Optional(Type.String()),
      current_work: Type.Optional(Type.String()),
      next_work: Type.Optional(Type.String()),
      percent_complete: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
      snooze_minutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 60 })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const pctx = parentContext(ctx);
      const data = await apiJson("POST", "/api/v2/goals/progress", {
        conversationId: pctx.parentConversationId,
        session: pctx.session,
        hypothesis: params.hypothesis || "",
        key_insight: params.key_insight || "",
        current_work: params.current_work || "",
        next_work: params.next_work || "",
        percent_complete: params.percent_complete ?? null,
        snooze_minutes: params.snooze_minutes ?? null,
      }, signal);
      const g = data.goal;
      const text = g
        ? `Goal progress recorded (Round ${g.currentRound}/${g.maxRounds} · ${g.percentComplete}%${g.bestMetric != null ? ` · best=${g.bestMetric}` : ""}).`
        : "Goal progress recorded.";
      return { content: [{ type: "text" as const, text }], details: data };
    },
  });

  pi.registerTool({
    name: "goal_complete",
    label: "goal_complete",
    description: "Signal to Chattering's Goal Manager that you verified the objective as complete ('complete') or hit an unrecoverable blocker ('blocked').",
    parameters: Type.Object({
      status: StringEnum(["complete", "blocked"] as const),
      summary: Type.String(),
      evidence: Type.Optional(Type.String()),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const pctx = parentContext(ctx);
      const data = await apiJson("POST", "/api/v2/goals/complete", {
        conversationId: pctx.parentConversationId,
        session: pctx.session,
        status: params.status,
        summary: params.summary,
        evidence: params.evidence || "",
      }, signal);
      return { content: [{ type: "text" as const, text: `Goal outcome recorded: ${data.recorded || params.status}.` }], details: data };
    },
  });

  pi.registerTool({
    name: "cg_submit_artifact",
    label: "cg_submit_artifact",
    description: "Submit a structured JSON artifact for a Chattering Compute Graph node (e.g. 'vision_proposal', 'vision_plan', 'task_result', 'verification_report', 'delivery_brief'). Validates against its JSON Schema in-turn so errors can be fixed immediately.",
    parameters: Type.Object({
      name: Type.String({ description: "Artifact name (e.g. 'vision_proposal', 'vision_plan', 'task_result', 'verification_report', 'delivery_brief')." }),
      payload: Type.Any({ description: "Structured JSON object (or JSON string) matching the required artifact schema." }),
      run_id: Type.Optional(Type.String()),
      node_id: Type.Optional(Type.String()),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const check = cgArtifacts
        ? cgArtifacts.validateArtifactSubmission({ name: params.name, payload: params.payload })
        : { ok: true, name: String(params.name || ""), payload: params.payload, digest: null };
      if (!check.ok) {
        throw new Error(check.message);
      }
      const pctx = parentContext(ctx);
      const runId = String(params.run_id || process.env.CHATTERING_CG_RUN_ID || "").trim();
      const nodeId = String(params.node_id || process.env.CHATTERING_CG_NODE_ID || "").trim();
      let data: any = { name: check.name, digest: check.digest };
      if (runId) {
        try {
          data = await apiJson("POST", `/api/v2/graphs/runs/${encodeURIComponent(runId)}/artifacts`, {
            runId,
            nodeId,
            name: check.name,
            payload: check.payload,
            digest: check.digest,
            conversationId: pctx.parentConversationId,
            session: pctx.session,
          }, signal);
        } catch (e: any) {
          if (e && /400|422|schema|invalid/i.test(String(e.message || ""))) throw e;
        }
      }
      return {
        content: [{ type: "text" as const, text: `Artifact "${check.name}" validated (${data?.digest || check.digest || "ok"}).` }],
        details: data,
      };
    },
  });
}
