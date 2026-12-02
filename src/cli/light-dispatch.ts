// #1778 T7: the light path of `src/cli/main.js`. A command that needs nothing from the shared invocation setup in `main.ts`
// (project selection, caller identity, audit) reaches its command module from here, and never loads `main.ts` or `hub/config.ts`.
// Anything else returns false and `main.js` falls through to `main.ts`, so no command changes behavior.
import { commandLoader } from "./command-table.ts";
import type { CommandContext } from "./command-context.ts";

/** The environment markers `detectCliIdentity` reads. With none set, and no recovery, instructed-child or project marker, the caller is the person's own shell (`role: "console"`). */
const MARKER = /^(?:AGENTHUB_(?:PEER_ID|PROJECT_DIR|INSTRUCTED|RECOVERY)|CLAUDECODE$|CLAUDE_CODE_SESSION_ID$|CODEX_THREAD_ID$)/;

/** The commands whose behavior for that caller is exactly what their module does: `version` prints, `instruction-hook` returns unless the caller is an agent. */
const LIGHT = new Set(["version", "--version", "instruction-hook"]);

// used-by: src/cli/main.js (through runLight)
export function isLightInvocation(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): boolean {
  if (argv.length !== 1 || !LIGHT.has(argv[0]!)) return false;
  return !Object.keys(env).some(key => MARKER.test(key));
}

// used-by: src/cli/main.js
/** Runs the command and answers true, or answers false without side effects when the invocation is not a light one. */
export async function runLight(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): Promise<boolean> {
  if (!isLightInvocation(argv, env)) return false;
  const load = commandLoader(argv[0]!, []);
  if (!load) return false;
  // Only what these modules read: the person's shell has no hub connection to make.
  const context = { args: [], caller: { role: "console" }, liveTest: false, connect: async () => { throw new Error("no hub connection on the light path"); } } as unknown as CommandContext;
  await (await load()).run(context);
  return true;
}
