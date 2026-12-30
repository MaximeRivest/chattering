// Chattering v2 "Ask me first" interactive permission gate for Pi (`pi --mode rpc`).
// Inert unless `CHATTERING_PI_ASK=1` is set on the process environment.
// Intercepts mutating/external tool calls via `pi.on("tool_call")` and prompts
// the user right inside Chattering's timeline via `ctx.ui.select` (`extension_ui_request`).

const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "glob",
  "chattering_search",
  "chattering_show",
  "records_search",
  "records_show",
  "ink_view",
  "ink_select",
  "ink_preview",
  "artifact",
  "show",
  "delegation_status",
]);

function summarizeInput(toolName: string, input: any): string {
  if (!input || typeof input !== "object") return "";
  const raw =
    input.command ||
    input.cmd ||
    input.path ||
    input.file_path ||
    input.title ||
    input.url ||
    input.query ||
    "";
  const clean = String(raw).replace(/\s+/g, " ").trim();
  if (clean) return clean.length > 160 ? clean.slice(0, 159) + "…" : clean;
  try {
    const js = JSON.stringify(input);
    return js.length > 160 ? js.slice(0, 159) + "…" : js;
  } catch {
    return toolName;
  }
}

export default function registerAskMode(pi: any) {
  if (process.env.CHATTERING_PI_ASK !== "1") return;

  const sessionAllowedTools = new Set<string>();

  pi.on("tool_call", async (event: any, ctx: any) => {
    const toolName = String(event?.toolName || event?.name || "tool");
    if (READ_ONLY_TOOLS.has(toolName) || sessionAllowedTools.has(toolName)) {
      return;
    }
    if (!ctx?.ui || typeof ctx.ui.select !== "function") {
      return { block: true, reason: `Blocked ${toolName}: interactive approval UI unavailable.` };
    }

    const input = event?.input ?? event?.args ?? {};
    const summary = summarizeInput(toolName, input);
    const subject = summary
      ? `Allow Pi to run ${toolName}: ${summary}`
      : `Allow Pi to use ${toolName}`;

    const allowOnce = "Allow once";
    const allowSession = `Allow ${toolName} this session`;
    const deny = "Deny";

    const picked = await ctx.ui.select(subject, [allowOnce, allowSession, deny]);
    if (picked === allowSession) {
      sessionAllowedTools.add(toolName);
      return;
    }
    if (picked === allowOnce) {
      return;
    }
    return {
      block: true,
      reason: `User denied ${toolName} in Chattering.`,
    };
  });
}
