import { shellQuote } from "../../cli/terminal-recovery.ts";
import { conductorMayDelegate } from "../conductor-access.ts";
import { INSTRUCTION_IMPORT_CHILD_TIMEOUT_MS } from "../instructed-exact.ts";
import type { DaemonScope } from "./scope.ts";

/** Applying imports read two GitHub page sets and write the board. Recheck the conductor before each effect. */
export function instructedRoadmapImport(scope: DaemonScope, peer: string, argv: readonly string[]) {
  return {
    timeoutMs: INSTRUCTION_IMPORT_CHILD_TIMEOUT_MS,
    refusal: () => conductorMayDelegate(scope.config.roles, peer) ? undefined : `only the configured conductor may run the applying roadmap import; this peer is not that conductor, or the roles block names no single conductor. The person runs it in a terminal:\n\n\`\`\`sh\ncd ${shellQuote(scope.opts.cwd)} && ahub ${argv.map(shellQuote).join(" ")}\n\`\`\`\n\nSuccess: the import reports its result in that terminal.`,
  };
}
