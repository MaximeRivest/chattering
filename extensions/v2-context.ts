import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";

// Delivers Chattering v2's per-turn injected context (`<project_memory>`,
// `<attached_*>`, mode instructions, etc.) as a hidden `custom_message` on
// `session_start`—before the RPC `prompt` arrives—so Pi's `input` extensions
// (such as `@file` auto-injectors) and Turn 1 `/command` expansion only see
// what the human actually typed, while the LLM still receives the full,
// unmodified context ahead of the user's message in the cached prefix.
export default function (pi: ExtensionAPI) {
  let injected = false;

  pi.on("session_start", () => {
    if (injected) return;
    const filePath = process.env.CHATTERING_PI_CONTEXT_FILE;
    delete process.env.CHATTERING_PI_CONTEXT_FILE;
    if (!filePath) return;
    injected = true;
    try {
      const content = readFileSync(filePath, "utf8");
      if (!content) return;
      pi.sendMessage(
        {
          customType: "chattering-context",
          content,
          display: false,
        },
        { triggerTurn: false },
      );
    } catch {
      // Never block the turn if the staged context file is unavailable.
    }
  });
}
