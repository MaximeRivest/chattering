import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

// Captures both the system prompt and the exact provider wire request/response
// per API call for Chattering's Trace Studio & /sysprompt:
//   - <session>-pending.md:    system prompt assembled before provider hooks
//   - <session>-wire.md:       system prompt extracted from the last wire payload
//   - <session>-wire-meta.json: summary metadata for the last wire payload
//   - <session>-wire-trace.jsonl: content-addressed exact wire trace
//       (wire-shape + wire-blob + wire-call + wire-response) with SHA-256
//       requestDigest verification so every API call can be reconstructed
//       identically to what the receiving provider server saw.

type Capture = { at: string; text: string; model?: string };

const SECRET_HEADER_RE = /^(authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|cookie|set-cookie|x-auth-token|x-session-token)$/i;
const SECRET_VALUE_RE = /(bearer\s+\S+|sk-[a-z0-9_-]{12,}|aiza[a-z0-9_-]{16,})/i;
const MAX_WIRE_BLOB_BYTES = 16 * 1024 * 1024;

function cacheDir() {
  return join(process.env.PI_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "cache", "sysprompt");
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map(v => (v === undefined ? "null" : canonicalJson(v))).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

function sha256Canon(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function sanitizeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  const entries = typeof (raw as any).entries === "function"
    ? Array.from((raw as any).entries() as Iterable<[string, unknown]>)
    : Object.entries(raw as Record<string, unknown>);
  for (const [k, v] of entries) {
    const key = String(k || "").trim();
    if (!key) continue;
    const val = Array.isArray(v) ? v.join(", ") : String(v ?? "");
    if (SECRET_HEADER_RE.test(key) || SECRET_VALUE_RE.test(val)) {
      out[key] = "<redacted>";
    } else {
      out[key] = val;
    }
  }
  return out;
}

function inferEndpoint(model: any): { api: string; baseUrl: string; endpointPath: string; url: string; authHeader: Record<string, string> } {
  const api = String(model?.api || "");
  const modelId = String(model?.id || "");
  const rawBase = String(model?.baseUrl || "").replace(/\/+$/, "");
  if (api === "anthropic-messages") {
    const base = rawBase || "https://api.anthropic.com";
    const ep = base.endsWith("/v1") ? "/messages" : "/v1/messages";
    return {
      api,
      baseUrl: base,
      endpointPath: ep,
      url: base + ep,
      authHeader: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "$ANTHROPIC_API_KEY",
      },
    };
  }
  if (api === "openai-responses" || api === "openai-codex-responses") {
    const base = rawBase || "https://api.openai.com/v1";
    const ep = "/responses";
    return {
      api,
      baseUrl: base,
      endpointPath: ep,
      url: base + ep,
      authHeader: {
        "content-type": "application/json",
        authorization: "Bearer $OPENAI_API_KEY",
      },
    };
  }
  if (api === "openai-completions") {
    const base = rawBase || "https://api.openai.com/v1";
    const ep = "/chat/completions";
    return {
      api,
      baseUrl: base,
      endpointPath: ep,
      url: base + ep,
      authHeader: {
        "content-type": "application/json",
        authorization: "Bearer $OPENAI_API_KEY",
      },
    };
  }
  if (api === "google-generative-ai" || api === "google-gemini-cli" || api === "google-vertex") {
    const base = rawBase || "https://generativelanguage.googleapis.com/v1beta";
    const ep = `/models/${encodeURIComponent(modelId || "gemini")}:streamGenerateContent?alt=sse`;
    return {
      api,
      baseUrl: base,
      endpointPath: ep,
      url: base + ep,
      authHeader: {
        "content-type": "application/json",
        "x-goog-api-key": "$GEMINI_API_KEY",
      },
    };
  }
  return {
    api: api || "unknown",
    baseUrl: rawBase,
    endpointPath: "",
    url: rawBase,
    authHeader: { "content-type": "application/json" },
  };
}

// Provider payloads differ. Pull the system text from the known shapes.
function systemFromPayload(payload: any): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const blocks = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map((b: any) => typeof b === "string" ? b : b?.text ?? "").filter(Boolean).join("\n\n");
    return undefined;
  };
  if (payload.system !== undefined) return blocks(payload.system);                       // Anthropic
  if (typeof payload.instructions === "string") return payload.instructions;               // OpenAI responses
  if (payload.systemInstruction?.parts) return blocks(payload.systemInstruction.parts);    // Google
  if (Array.isArray(payload.messages)) {                                                   // OpenAI chat and compatibles
    const sys = payload.messages.filter((m: any) => m?.role === "system" || m?.role === "developer");
    if (sys.length) return sys.map((m: any) => blocks(m.content)).filter(Boolean).join("\n\n");
  }
  if (Array.isArray(payload.contents) && payload.system_instruction) return blocks(payload.system_instruction.parts);
  return undefined;
}

function splitPayloadParts(payload: any): {
  systemKey: string | null;
  systemVal: unknown;
  toolsKey: string | null;
  toolsVal: unknown;
  messageKey: string | null;
  messages: unknown[];
  params: Record<string, unknown>;
} {
  const p: Record<string, unknown> = payload && typeof payload === "object" ? payload : {};
  let systemKey: string | null = null;
  for (const k of ["system", "instructions", "systemInstruction", "system_instruction"]) {
    if (p[k] !== undefined) { systemKey = k; break; }
  }
  const toolsKey = p.tools !== undefined ? "tools" : null;
  let messageKey: string | null = null;
  for (const k of ["messages", "input", "contents"]) {
    if (Array.isArray(p[k])) { messageKey = k; break; }
  }
  const params: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === systemKey || k === toolsKey || k === messageKey) continue;
    params[k] = v;
  }
  return {
    systemKey,
    systemVal: systemKey ? p[systemKey] : undefined,
    toolsKey,
    toolsVal: toolsKey ? p[toolsKey] : undefined,
    messageKey,
    messages: messageKey && Array.isArray(p[messageKey]) ? (p[messageKey] as unknown[]) : [],
    params,
  };
}

function lineDiff(a: string, b: string): string {
  const x = a.split("\n"), y = b.split("\n");
  const n = x.length, m = y.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push("  " + x[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push("- " + x[i++]);
    else out.push("+ " + y[j++]);
  }
  while (i < n) out.push("- " + x[i++]);
  while (j < m) out.push("+ " + y[j++]);
  return out.join("\n");
}

export default function promptCapture(pi: ExtensionAPI) {
  let pending: Capture | undefined;
  let wire: Capture | undefined;
  let sessionKey = "session";
  let callSeq = 0;
  let seenShapes = new Set<string>();
  let seenBlobs = new Set<string>();

  function save(kind: "pending" | "wire", capture: Capture) {
    try {
      mkdirSync(cacheDir(), { recursive: true });
      writeFileSync(join(cacheDir(), `${sessionKey}-${kind}.md`), `<!-- ${kind} ${capture.at} ${capture.model ?? ""} -->\n${capture.text}\n`, "utf8");
    } catch {}
  }

  function appendTrace(record: Record<string, unknown>) {
    try {
      const dir = cacheDir();
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, `${sessionKey}-wire-trace.jsonl`), JSON.stringify(record) + "\n", "utf8");
    } catch {}
  }

  pi.on("session_start", async (_event, ctx) => {
    pending = wire = undefined;
    callSeq = 0;
    seenShapes = new Set();
    seenBlobs = new Set();
    sessionKey = ctx.sessionManager.getSessionId?.() || "session";
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (sessionKey === "session" && ctx.sessionManager?.getSessionId) {
      sessionKey = ctx.sessionManager.getSessionId() || "session";
    }
    pending = { at: new Date().toISOString(), text: event.systemPrompt, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined };
    save("pending", pending);
  });

  pi.on("before_provider_request", async (event, ctx) => {
    const p: any = event.payload;
    if (!p || typeof p !== "object") return;
    if (sessionKey === "session" && ctx.sessionManager?.getSessionId) {
      sessionKey = ctx.sessionManager.getSessionId() || "session";
    }
    const at = new Date().toISOString();
    const modelStr = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    const text = systemFromPayload(p);
    if (text !== undefined) {
      wire = { at, text, model: modelStr };
      save("wire", wire);
    }

    // Legacy wire-meta.json (kept 100% compatible)
    let totalPayloadChars = 0;
    try { totalPayloadChars = JSON.stringify(p).length; } catch {}
    try {
      const msgs = Array.isArray(p.messages) ? p.messages : Array.isArray(p.contents) ? p.contents : Array.isArray(p.input) ? p.input : [];
      const tools = Array.isArray(p.tools)
        ? p.tools.map((t: any) => t?.name || t?.function?.name || (Array.isArray(t?.functionDeclarations) ? t.functionDeclarations.map((d: any) => d?.name).filter(Boolean) : "")).flat().filter(Boolean)
        : [];
      const meta = {
        at,
        model: modelStr ?? null,
        api: ctx.model?.api ?? null,
        systemChars: text ? text.length : 0,
        messageCount: msgs.length,
        toolCount: tools.length,
        toolNames: tools.slice(0, 64),
        totalPayloadChars,
      };
      mkdirSync(cacheDir(), { recursive: true });
      writeFileSync(join(cacheDir(), `${sessionKey}-wire-meta.json`), JSON.stringify(meta), "utf8");
    } catch {}

    // Content-addressed full verbatim wire trace (wire-trace.jsonl)
    try {
      callSeq += 1;
      const parts = splitPayloadParts(p);
      const shapeObj = {
        systemKey: parts.systemKey,
        system: parts.systemVal,
        toolsKey: parts.toolsKey,
        tools: parts.toolsVal,
      };
      const shapeHash = sha256Canon(shapeObj);
      if (!seenShapes.has(shapeHash)) {
        seenShapes.add(shapeHash);
        appendTrace({ type: "wire-shape", hash: shapeHash, ...shapeObj });
      }

      const messageHashes: string[] = [];
      let blobOversized = false;
      for (const item of parts.messages) {
        const h = sha256Canon(item);
        messageHashes.push(h);
        if (!seenBlobs.has(h)) {
          const encoded = JSON.stringify(item);
          if (encoded.length <= MAX_WIRE_BLOB_BYTES) {
            seenBlobs.add(h);
            appendTrace({ type: "wire-blob", hash: h, item });
          } else {
            blobOversized = true;
          }
        }
      }

      const ep = inferEndpoint(ctx.model);
      const customHeaders = sanitizeHeaders(ctx.model?.headers);
      const headers = { ...ep.authHeader, ...customHeaders };
      const requestDigest = sha256Canon(p);

      appendTrace({
        type: "wire-call",
        seq: callSeq,
        at,
        provider: ctx.model?.provider ?? null,
        model: modelStr ?? (typeof p.model === "string" ? p.model : null),
        api: ep.api,
        url: ep.url,
        baseUrl: ep.baseUrl,
        endpointPath: ep.endpointPath,
        headers,
        shapeHash,
        messageKey: parts.messageKey,
        messageHashes,
        params: parts.params,
        keyOrder: Object.keys(p),
        totalPayloadChars,
        requestDigest,
        ...(blobOversized ? { blobOversized: true } : {}),
      });
    } catch {}
  });

  pi.on("after_provider_response", async (event) => {
    try {
      if (callSeq <= 0) return;
      appendTrace({
        type: "wire-response",
        seq: callSeq,
        at: new Date().toISOString(),
        status: typeof (event as any)?.status === "number" ? (event as any).status : null,
        headers: sanitizeHeaders((event as any)?.headers),
      });
    } catch {}
  });

  pi.registerCommand("sysprompt", {
    description: "Show the system prompt: last one sent on the wire (default), pending, or diff",
    getArgumentCompletions: () => [{ value: "wire", label: "last sent to the provider" }, { value: "pending", label: "as assembled before the last turn" }, { value: "diff", label: "pending vs wire" }],
    handler: async (args, ctx) => {
      const which = args.trim().toLowerCase() || "wire";
      const header = (kind: string, c: Capture) => `# ${kind} system prompt — ${c.at} — ${c.model ?? "unknown model"} — ${c.text.length} chars\n\n`;
      let body: string;
      if (which === "pending") {
        if (!pending) { ctx.ui.notify("No turn has started yet in this session.", "warning"); return; }
        body = header("pending", pending) + pending.text;
      } else if (which === "diff") {
        if (!pending || !wire) { ctx.ui.notify("Need one full turn first (pending and wire captures).", "warning"); return; }
        body = pending.text === wire.text ? "pending and wire system prompts are identical" : `# pending (-) vs wire (+)\n\n${lineDiff(pending.text, wire.text)}`;
      } else {
        if (!wire) { ctx.ui.notify("No provider request has been sent yet in this session.", "warning"); return; }
        body = header("wire", wire) + wire.text;
      }
      if (ctx.hasUI) await ctx.ui.editor("System prompt (read-only view, Esc to close)", body);
      else console.log(body);
      ctx.ui.notify(`Files: ${join(cacheDir(), sessionKey + "-{pending,wire}.md")}`, "info");
    },
  });
}
