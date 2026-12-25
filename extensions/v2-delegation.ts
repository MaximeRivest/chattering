import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

function formatBrief(d: any): string {
  if (!d) return "";
  const st = d.stats || {};
  const lines = [
    `Delegation ${d.id}: "${d.title}"${d.role ? ` [${d.role}]` : ""}`,
    `  Harness: ${d.agentId}${d.modelLabel && d.modelLabel !== d.agentId ? ` (${d.modelLabel})` : ""} · account:${d.accountId || "default"} · effort:${d.effort} · access:${d.accessMode}`,
    `  Status: ${d.status} · review:${d.review}${d.paused ? " · PAUSED" : ""} · depth:${d.depth} · conv:v2:${d.childConversationId}`,
  ];
  if (st.toolCount || st.filesTouchedCount) {
    lines.push(`  Work: ${st.toolCount || 0} tools · ${st.filesTouchedCount || 0} files touched`);
  }
  if (st.pendingApprovalCount) {
    lines.push(`  Waiting for user approval (${st.pendingApprovalCount}): ${(st.pendingApprovals || []).map((a: any) => a.subject).join("; ")}`);
  }
  if (d.errorText) lines.push(`  Error: ${d.errorText}`);
  if (d.resultSummary) lines.push(`  Result:\n${d.resultSummary}`);
  return lines.join("\n");
}

export default function v2Delegation(pi: ExtensionAPI) {
  pi.registerTool({
    name: "delegate_agents",
    label: "delegate_agents",
    description: "List all available AI harnesses (agy/Antigravity, claude/Claude Code, codex, pi, muse), accounts, models, and access modes you can delegate to in Chattering.",
    promptSnippet: "List available AI harnesses (Antigravity, Claude Code, Codex, Pi, Muse) and their models for delegation",
    parameters: Type.Object({
      refresh: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const qs = new URLSearchParams();
      if (ctx?.cwd) qs.set("cwd", ctx.cwd);
      if (params.refresh) qs.set("refresh", "1");
      const data = await apiJson("GET", `/api/v2/delegations/agents?${qs}`, null, signal);
      const agents = Array.isArray(data.agents) ? data.agents : [];
      const text = agents.map((a: any) => {
        const status = a.available ? "available" : `unavailable (${a.unavailableReason || "not installed"})`;
        const models = (a.models || []).slice(0, 12).map((m: any) => m.id).join(", ");
        return `- ${a.agentId}${a.account && a.account !== "default" ? ` (account:${a.account})` : ""} [${status}]` + (models ? `\n    models: ${models}` : "");
      }).join("\n") || "No AI harnesses discovered.";
      return { content: [{ type: "text" as const, text }], details: data };
    },
  });

  pi.registerTool({
    name: "delegate",
    label: "delegate",
    description: "Delegate a task to ANY AI harness and model (agy, claude, codex, pi, muse) as a durable, live, user-inspectable child conversation in Chattering. Async by default (wait=false) for parallel fan-out, or pass wait=true to wait for completion.",
    promptSnippet: "Delegate a task to any AI harness (Antigravity, Claude Code, Codex, Pi, Muse) as a live subagent conversation",
    promptGuidelines: [
      "Use delegate_agents to see available harnesses/models, delegate to launch subagents on any harness (wait=false for parallel work + delegate_wait to join, or wait=true for a blocking step), delegate_read to inspect full transcripts/diffs, and delegate_review after verifying results.",
    ],
    parameters: Type.Object({
      title: Type.String(),
      prompt: Type.String(),
      role: Type.Optional(Type.String()),
      agent: Type.Optional(Type.String()),
      account: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      effort: Type.Optional(StringEnum(["quick", "normal", "deep", "max"] as const)),
      access_mode: Type.Optional(StringEnum(["look", "ask", "full"] as const)),
      cwd: Type.Optional(Type.String()),
      wait: Type.Optional(Type.Boolean()),
      timeout_sec: Type.Optional(Type.Integer({ minimum: 5, maximum: 1800 })),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const data = await apiJson("POST", "/api/v2/delegations", {
        ...parentContext(ctx),
        title: params.title,
        role: params.role || "",
        prompt: params.prompt,
        agent: params.agent || "",
        account: params.account || "default",
        model: params.model || null,
        effort: params.effort || "normal",
        access_mode: params.access_mode || "",
        cwd: params.cwd || ctx?.cwd || undefined,
        wait: Boolean(params.wait),
        timeoutSec: params.timeout_sec,
      }, signal);
      const head = data.waited
        ? (data.timedOut ? "Delegated subagent is still running (wait timed out):" : "Delegated subagent finished:")
        : "Delegated subagent launched in background:";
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
        ? (data.timedOut ? "Wait timed out:\n\n" : "Wait complete:\n\n") + list.map(formatBrief).join("\n\n")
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
      model: Type.Optional(Type.String()),
      effort: Type.Optional(StringEnum(["quick", "normal", "deep", "max"] as const)),
      wait: Type.Optional(Type.Boolean()),
      timeout_sec: Type.Optional(Type.Integer({ minimum: 5, maximum: 1800 })),
    }),
    async execute(_id, params, signal) {
      const data = await apiJson("POST", `/api/v2/delegations/${encodeURIComponent(params.id)}/send`, {
        message: params.message,
        agent: params.agent || "",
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
    description: "Read full turns, tool calls, diffs, and outputs of a delegated subagent conversation.",
    parameters: Type.Object({
      id: Type.String(),
      include_tools: Type.Optional(Type.Boolean()),
      tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    }),
    async execute(_id, params, signal) {
      const qs = new URLSearchParams();
      if (params.include_tools === false) qs.set("includeTools", "0");
      if (params.tail != null) qs.set("tail", String(params.tail));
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
}
