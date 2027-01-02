import { parseInstructionHook } from "../instruction-hook.ts";
import type { CommandContext } from "../command-context.ts";

export async function run({ args, caller, connect, liveTest }: CommandContext) {
    if (args.length || caller.role !== "tools" || liveTest) return;
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of process.stdin) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 1024 * 1024) return; chunks.push(bytes); }
      const input = Buffer.concat(chunks).toString("utf8");
      const message = parseInstructionHook(input, process.env);
      if (!message) return;
      const hub = await connect(2000);
      try {
        if (message.op === "pending" && !hub.features.includes("handoff_step")) delete message.intent;
        await hub.request(message, 2000);
      } finally { hub.close(); }
    } catch { /* Hook failure never alters the native prompt or reveals it. */ }
  }
