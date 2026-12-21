import { selfCommand } from "../self-command.ts";
import { builtinDeclarationOf } from "../../adapters/declaration-catalog.ts";
import { join } from "node:path";
import { projectChildEnv } from "../../hub/project.ts";
import type { CommandContext } from "../command-context.ts";
import { LAUNCH_LINE_MIN_DAEMON, buildLaunchLineCommand, daemonMeetsContract, parseLaunchLineArgs, resolveLaunchExecutable } from "../launch-line-plan.ts";

export async function run({ args, caller, cwd, stateDir, connect, fail, outputOptions }: CommandContext): Promise<void> {
  const split = args.indexOf("--"), head = split < 0 ? args : args.slice(0, split);
  const options = outputOptions(head);
  const request = parseLaunchLineArgs(args);
  if ("refusal" in request) return fail(`${request.refusal}; see ahub help launch-line`);
  if (!options.json) return fail("usage: ahub launch-line <kind> --json [--exec <absolute-path|self>] [--command <launch command> | -- <launch arguments>]");
  const { kind } = request;
  if (caller.role !== "console") return fail("launch-line is person-only; run ahub launch-line <kind> --json from your terminal");
  const definition = kind && builtinDeclarationOf(kind);
  if (!kind || !definition || !definition.session.launchRecord || !["claude-channel", "codex-appserver"].includes(definition.transport)) return fail("no companion launch for this kind; use ahub launch-line claude --json or ahub launch-line codex --json");
  const [runtime, entry] = selfCommand([], join(import.meta.dir, "..", "main.js"));
  const executable = resolveLaunchExecutable(request.exec, { runtime, entry });
  if ("refusal" in executable) return fail(`${executable.refusal}; see ahub help launch-line`);
  const hub = await connect();
  try {
    const { status } = await hub.request({ t: "status" });
    // A daemon older than this contract never yields a join line: nothing is printed (#1963).
    if (!daemonMeetsContract(status?.version)) return fail(`running hub is older than ${LAUNCH_LINE_MIN_DAEMON} or does not report its version; run ahub upgrade, then retry`);
    if (status?.cwd !== cwd) return fail("project status is unavailable; inspect ahub status before requesting a launch line");
    if (status.peers?.[kind]?.rostered === false) return fail(`${kind} is off roster; check ahub status before retrying`);
    // The normal terminal entry applies the selected home, permissions and native handshakes when Orca actually launches it.
    if (options.json) console.log(JSON.stringify({
      command: buildLaunchLineCommand(cwd, kind, executable, request.launchArgs),
      env: projectChildEnv({ root: cwd, stateDir }),
    }));
  } finally { hub.close(); }
}
