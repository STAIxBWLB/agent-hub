import { builtinDeclarationOf } from "../../adapters/declaration-catalog.ts";
import { projectChildEnv } from "../../hub/project.ts";
import type { CommandContext } from "../command-context.ts";
import { shellQuote } from "../shell-quote.ts";

export async function run({ args, caller, cwd, stateDir, connect, fail, outputOptions }: CommandContext): Promise<void> {
  const options = outputOptions();
  const [kind, format] = args;
  if (!options.json || args.length !== 2 || format !== "--json") return fail("usage: ahub launch-line <kind> --json");
  if (caller.role !== "console") return fail("launch-line is person-only; run ahub launch-line <kind> --json from your terminal");
  const definition = kind && builtinDeclarationOf(kind);
  if (!kind || !definition || !definition.session.launchRecord || !["claude-channel", "codex-appserver"].includes(definition.transport)) return fail("no companion launch for this kind; use ahub launch-line claude --json or ahub launch-line codex --json");
  const hub = await connect();
  try {
    const { status } = await hub.request({ t: "status" });
    if (status?.cwd !== cwd) return fail("project status is unavailable; inspect ahub status before requesting a launch line");
    if (status.peers?.[kind]?.rostered === false) return fail(`${kind} is off roster; check ahub status before retrying`);
    // The normal terminal entry applies the selected home, permissions and native handshakes when Orca actually launches it.
    if (options.json) console.log(JSON.stringify({
      command: `ahub --project ${shellQuote(cwd)} ${kind}`,
      env: projectChildEnv({ root: cwd, stateDir }),
    }));
  } finally { hub.close(); }
}
