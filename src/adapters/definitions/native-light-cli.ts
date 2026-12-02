import { NATIVE_ADAPTER_POLICY as policy } from "./native-adapter-policy.ts";
import type { NativeCliDispatchEntry, NativeCliEntryContext } from "./native-cli-entry-types.ts";

function entry(
  kind: "claude" | "codex" | "jcode",
  execute: (context: NativeCliEntryContext) => Promise<void>,
): NativeCliDispatchEntry {
  const { metadata, cli } = policy[kind];
  return Object.freeze({ command: cli.command, lifecycleAdmission: true, execute,
    definition: Object.freeze({ transport: metadata.transport, cli, session: {} }),
  });
}

export const LIGHT_NATIVE_CLI_ENTRIES = Object.freeze({
  claude: entry("claude", async context => (await import("./native-cli-entry-claude.ts")).runClaudeEntry(context)),
  codex: entry("codex", async context => (await import("./native-cli-entry-codex.ts")).runCodexEntry(context)),
  jcode: entry("jcode", async context => (await import("./native-cli-entry-jcode.ts")).runJcodeEntry(context)),
});
