import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const load = createRequire(import.meta.url);
const ink = load('../ink-tools.js');

export default function drawing(pi: ExtensionAPI) {
  const port = Number(process.env.CHATTERING_PORT);
  if (!port) return;
  const access = process.env.CHATTERING_ACCESS_MODE;
  const mode = access === 'ask' && process.env.CHATTERING_PI_ASK === '1' ? 'full' : access;
  async function post(body: unknown, signal?: AbortSignal) {
    const token =
      process.env.CHATTERING_TOKEN ||
      (process.env.CHATTERING_TOKEN_FILE && readFileSync(process.env.CHATTERING_TOKEN_FILE, 'utf8').trim());
    const response = await fetch(`http://127.0.0.1:${port}/api/ink/drawing`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Drawing tools unavailable (HTTP ${response.status})`);
    return data;
  }
  // Ask mode must not preview a single mark before the permission gate.
  const stream = access === 'full' ? load('../ink-stream.js').streamDrawings({ post }) : null;
  if (stream) {
    pi.on('message_update', (event, ctx) => stream.update(event.assistantMessageEvent, ctx.cwd));
    pi.on('agent_end', async () => {
      await stream.clear();
    });
    pi.on('session_shutdown', async () => {
      await stream.clear();
    });
  }
  for (const tool of ink.available(mode)) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      ...(tool.name === 'ink_draw' ? { promptGuidelines: [ink.note] } : {}),
      async execute(id, args, signal, _update, ctx) {
        const input = stream && tool.name === 'ink_draw' ? await stream.finish(id, args) : args;
        return ink.execute(tool.name, input, {
          cwd: ctx.cwd,
          access: mode,
          post: (body: unknown) => post(body, signal),
        });
      },
    });
  }
}
