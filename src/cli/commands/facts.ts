import { claudePeer as defaultChannelPeer } from "../../hub/claude-state.ts";
import { factsHook } from "../facts-hook.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    if (!args.includes("--hook")) return fail("usage: ahub facts --hook (a Claude Code PreToolUse, PostToolUse and Stop hook)");
    try {
      const out = await factsHook(await Bun.stdin.text(), stateDir, process.env.AGENTHUB_PEER_ID ?? defaultChannelPeer(undefined));
      if (out) console.log(out);
    } catch {
      // a hook that fails must not get in the way of the tool call
    }
  }
