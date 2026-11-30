import { terminalText } from "../console-state.ts";
import { loadConfig } from "../../hub/config.ts";
import { hubHome } from "../../hub/project.ts";
import { startProject } from "../../hub/lifecycle.ts";
import { UNATTENDED_WARNING } from "../launch.ts";
import { personEnv } from "../../hub/child-process.ts";
import { effectiveStartAgents, startProjectAgents } from "../start-agents-run.ts";
import { runConsole } from "../console.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, caller, connect, consoleInstalled, continuationId, continuationPeer, cwd, identity, liveTest, recoveryLauncherCurrent, registeredProject, stateDir, unattendedEnv, upHubCheck, upJsonDocument, warn } = context;
    const fail: CommandContext["fail"] = context.fail;
    // #1798: --wait is checked before the hub or any agent starts, so a bad value costs nothing (`upWait` is the one place it is read).
    const waitIndex = args.indexOf("--wait"), waitText = waitIndex >= 0 ? args[waitIndex + 1] : undefined;
    const upWaitS = waitIndex < 0 ? 15 : waitText === undefined || !/^\d+$/.test(waitText) ? NaN : Number(waitText);
    if (!(upWaitS <= 600)) return fail(`--wait needs a whole number of seconds from 0 to 600, got ${waitText === undefined || waitText === "" ? "nothing" : `"${terminalText(waitText)}"`}; nothing was started. Next: ahub up --wait 15`);
    const unattended = unattendedEnv || args.includes("--unattended");
    if (unattended) console.error(UNATTENDED_WARNING);
    const status = await startProject(registeredProject(), { unattended, liveTest, starting: pid => console.error(`ahub: hub is still starting, pid ${pid}; waiting for readiness, run ahub status in another terminal to inspect progress`), ...(recoveryLauncherCurrent ? { current: recoveryLauncherCurrent, env: { ...personEnv(process.env), AGENTHUB_RECOVERY_OPERATION: continuationId, AGENTHUB_PEER_ID: continuationPeer, AGENTHUB_RECOVERY_CONDUCTOR: continuationPeer, AGENTHUB_RECOVERY_CONTINUATION: continuationId } } : {}) });
    // #1798: under --json stdout holds exactly one JSON document, so the banner and the start lines go to stderr; their text is unchanged.
    const upJson = args.includes("--json") && !recoveryLauncherCurrent, stdoutLog = console.log;
    if (upJson) console.log = (...parts: unknown[]) => { process.stderr.write(`${parts.join(" ")}\n`); };
    console.log(`ahub up (ws://127.0.0.1:${status.controlPort}), state in ${stateDir}`);
    if (recoveryLauncherCurrent) { recoveryLauncherCurrent(); return; }
    // #608: the default agent set, only for a person's own `ahub up` (never an agent's, a live test's, or an upgrade or recovery relaunch, which set AGENTHUB_RECOVERY_OPERATION).
    let upAgents: readonly string[] | undefined;
    if (!args.includes("--no-agents") && !liveTest && caller.role === "console" && identity.role === "console" && !process.env.AGENTHUB_RECOVERY_OPERATION) {
      try {
        const chosen = effectiveStartAgents(cwd, loadConfig(cwd).start.agents, hubHome(), [cwd]);
        if (chosen.notice) warn(chosen.notice);
        for (const line of await startProjectAgents({ root: cwd, stateDir }, chosen.agents)) console.log(terminalText(line));
        upAgents = chosen.agents;
      } catch (error) { warn(`default agents were not started: ${terminalText((error as Error).message)}`); }
    }
    const upCheck = upAgents && await upHubCheck(upAgents, upWaitS, upJson);
    if (upJson) { console.log = stdoutLog; await upJsonDocument(upCheck); return; }
    if (process.stdin.isTTY && process.stdout.isTTY && !args.includes("--no-console")) await runConsole({ client: await connect(), cwd, stateDir, liveTest, installed: consoleInstalled() });
  }
