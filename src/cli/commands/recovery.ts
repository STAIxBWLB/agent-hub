import { assertConductorContinuation, authorizeConductorOperation, retireConductorOperation } from "../conductor-recovery.ts";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "../../hub/project.ts";
import { VERSION } from "../../version.ts";
import { operationIdPattern, readOperation, recoveryLock, recoveryRunner, supportsAction } from "../../hub/recovery-store.ts";
import { abortRecovery, disposeRecovery, recordRecoveryDelegation, repairedFreshSession, reattachRecovery, liveProjects, nextChoices, nextActionsText, publicOperation, recoveryCommand, type RecoveryOperation } from "../upgrade.ts";
import { makeRecoveryDriver } from "../upgrade-runtime.ts";
import { operationScreen } from "../upgrade-interactive.ts";
import { renderOperation, renderBlocked, renderSummary } from "../upgrade-presentation.ts";
import { renderRecoveryStatus } from "../upgrade-output.ts";
import { LIVE_TEST_PERSON_REFUSAL, liveTestRefusal } from "../identity.ts";
import { wrap } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";
import { isCompiledCli } from "../self-command.ts";

export async function run(context: CommandContext) {
    const { audit, cliDir, conductorPeer, cwd, delegatedPeer, humanRecovery, onTerminal, parseRecoveryReattach, printRecovery, printRecoveryStatus, recoveryDisplay, recoveryEndInspection, recoveryFormatting, spawnRecovery, takeFlags, upgradeHost, warn } = context;
    const fail: CommandContext["fail"] = context.fail;
    const display = recoveryDisplay();
    const [action, given, ...more] = display.args;
    const usage = "usage: ahub recovery [status|resume|abort] [<operation-id>] | ahub recovery dispose [<operation-id>] --fresh-session <peer>|--stop-and-archive --reason <text>";
    if (action === "reattach") {
      if (isCompiledCli) fail("restoring a terminal launcher requires the npm recovery coordinator; inspect ahub recovery status before retrying");
      const selected = parseRecoveryReattach(display.args);
      if (!selected) fail("usage: ahub recovery reattach <operation-id> codex|claude|pi");
      let operation: RecoveryOperation;
      try { operation = readOperation<RecoveryOperation>(selected.id); }
      catch { fail(`recovery receipt ${selected.id} cannot be read; inspect the retained operation with ahub recovery status ${selected.id}; no session was started`); }
      if (typeof operation.sourceRoot !== "string" || !operation.sourceRoot.trim()) fail(`recovery receipt ${selected.id} has no retained coordinator path; inspect it with ahub recovery status ${selected.id}; no session was started`);
      const coordinator = join(operation.sourceRoot, "src/cli/main.js");
      if (!existsSync(coordinator)) fail(`the retained coordinator for ${selected.id} is unavailable; restore its retained package and inspect ahub recovery status ${selected.id} before retrying; no session was started`);
      let coordinatorIsCurrent: boolean;
      try { coordinatorIsCurrent = realPath(coordinator) === realPath(join(cliDir, "main.js")); }
      catch { fail(`the retained coordinator for ${selected.id} cannot be resolved; inspect ahub recovery status ${selected.id} before retrying; no session was started`); }
      if (supportsAction(operation.sourceRoot, "reattach") && !coordinatorIsCurrent) {
        if (humanRecovery(display.json)) {
          for (const line of wrap("ahub: using the operation's retained coordinator for reattachment", display.options.columns)) console.error(line);
          if (display.options.verbose) for (const line of wrap(recoveryCommand(operation, "reattach", selected.peer), display.options.columns)) console.error(line);
        } else console.error(`ahub: using the operation's coordinator: ${recoveryCommand(operation, "reattach", selected.peer)}`);
        const formatting = recoveryFormatting(coordinator, display.options);
        const code = await new Promise<number>(resolve => {
          const child = spawn(process.execPath, [coordinator, "recovery", "reattach", selected.id, selected.peer, ...formatting], { cwd, stdio: display.json ? ["inherit", "ignore", "inherit"] : "inherit", env: process.env });
          child.on("error", () => { warn("coordinator could not start", recoveryCommand(operation, "status")); resolve(1); });
          child.on("close", status => resolve(status ?? 1));
        });
        process.exitCode = code;
        if (display.json && code === 0) console.log(JSON.stringify(publicOperation(readOperation<RecoveryOperation>(selected.id)), null, 2));
        return;
      }
      const result = await reattachRecovery(selected.id, selected.peer, makeRecoveryDriver());
      if (display.json) { console.log(JSON.stringify(publicOperation(result), null, 2)); return; }
      printRecovery(renderOperation(result, undefined, display.options));
      const live = await liveProjects(result, makeRecoveryDriver(undefined, delegatedPeer, undefined, conductorPeer).inspect);
      printRecovery(renderBlocked(result, nextChoices(result, undefined, live), display.options));
      return;
    }
    // #272: without an id, this project's hold (or a retained legacy machine hold); bare on a terminal, its screen.
    const named = !!given && operationIdPattern.test(given);
    const id = named ? given : recoveryLock(undefined, cwd);
    const rest = named || given === undefined ? more : [given, ...more];
    if (action === undefined && humanRecovery(display.json)) {
      if (!id) return console.log("no recovery operation is open");
      return onTerminal(async (io) => { await operationScreen(upgradeHost("restart", VERSION), io, id); }, display.options);
    }
    if (!["status", "resume", "abort", "dispose"].includes(action ?? "") || (action !== "dispose" && rest.length)) fail(usage);
    if (!id) fail("no recovery operation holds the lock; name one by its id");
    const delegatedFresh = delegatedPeer && action === "dispose" ? takeFlags(rest, ["--fresh-session", "--reason"], []).one["--fresh-session"] : undefined;
    let operation: RecoveryOperation;
    try { operation = readOperation<RecoveryOperation>(id); }
    catch (error) {
      if (delegatedFresh !== undefined) { audit("refused"); fail(LIVE_TEST_PERSON_REFUSAL); }
      throw error;
    }
    if (conductorPeer) assertConductorContinuation(operation, cwd);
    if (action !== "status" && isCompiledCli && !operation.plan.sourceExecutable)
      fail("this recovery requires its retained npm package coordinator; run ahub recovery resume with the matching npm CLI");
    if (delegatedFresh !== undefined) {
      const repairedFresh = repairedFreshSession(operation, delegatedFresh);
      if (repairedFresh === undefined || liveTestRefusal("recovery", display.args, { repairedFresh })) {
        audit("refused"); fail(LIVE_TEST_PERSON_REFUSAL);
      }
    }
    if (conductorPeer) {
      if (operation.id !== id) fail("conductor recovery authority unavailable; the person runs it in ahub console or a terminal [cause: operation-id]");
      await authorizeConductorOperation(operation, conductorPeer);
    }
    const runner = recoveryRunner(id);
    if (action === "status") {
      // #215: abort and resume are offered by what the open sources show, read as the runner's errors read them.
      const live = runner ? {} : await liveProjects(operation, makeRecoveryDriver(undefined, delegatedPeer, undefined, conductorPeer).inspect);
      if (display.json) console.log(JSON.stringify(publicOperation(operation, runner, live), null, 2));
      else printRecovery(renderRecoveryStatus(operation, runner, nextChoices(operation, runner, live), display.options));
    }
    else if (action === "abort") {
      await abortRecovery(id, makeRecoveryDriver(undefined, delegatedPeer, undefined, conductorPeer));
      if (conductorPeer) retireConductorOperation(readOperation<RecoveryOperation>(id), conductorPeer);
      if (display.json) console.log(JSON.stringify(publicOperation(readOperation<RecoveryOperation>(id)), null, 2));
      else console.log("preflight cancelled; no committed transition was rolled back");
    }
    else if (action === "dispose") {
      // Console authority; #408 live-test delegation remains for ordinary fresh choices, never repaired loss.
      const { one, rest: flags } = takeFlags(rest, ["--fresh-session", "--reason"], []);
      const stop = flags.length === 1 && flags[0] === "--stop-and-archive";
      const reason = one["--reason"]?.trim() ?? "";
      if (!reason || reason.length > 500 || (flags.length && !stop) || stop === !!one["--fresh-session"]) fail(usage);
      const result = await disposeRecovery(id, stop ? { stop: true } : { fresh: one["--fresh-session"]! }, reason, makeRecoveryDriver(undefined, delegatedPeer, undefined, conductorPeer));
      if (!stop) {
        if (display.json) { console.log(JSON.stringify(publicOperation(result), null, 2)); return spawnRecovery(result, true); }
        console.log(`${one["--fresh-session"]}: a fresh session is accepted and the lost one is recorded; resuming`);
        return spawnRecovery(result, false, humanRecovery(false) ? display.options : undefined);
      }
      if (display.json) console.log(JSON.stringify(publicOperation(result), null, 2));
      else printRecovery(renderSummary(result, await recoveryEndInspection(result), display.options));
    }
    else if (["completed", "cancelled"].includes(operation.phase)) console.log(display.json ? JSON.stringify(publicOperation(operation, runner), null, 2) : `recovery is already ${operation.phase}`);
    // #215: an operation being abandoned is never resumed, whichever coordinator started it (an older one would).
    else if (operation.disposition) fail(`a stop-and-archive of this operation is partway; nothing was resumed; ${nextActionsText(operation, await liveProjects(operation, makeRecoveryDriver(undefined, delegatedPeer, undefined, conductorPeer).inspect))}`);
    else if (runner === "unknown") {
      if (display.json) console.log(JSON.stringify(publicOperation(operation, runner), null, 2));
      else if (humanRecovery(false)) printRecoveryStatus(operation, "Runner ownership is unknown; nothing was started.", display.options);
      else console.log(`whether a runner holds this operation could not be read; nothing was started; ${recoveryCommand(operation, "status")}`);
    }
    else if (runner) {
      if (display.json) console.log(JSON.stringify(publicOperation(operation, runner), null, 2));
      else if (humanRecovery(false)) printRecoveryStatus(operation, `runner ${runner} is still working on this operation`, display.options);
      else console.log(`runner ${runner} is still working on this operation; ${recoveryCommand(operation, "status")}`);
    }
    else {
      if (delegatedPeer) operation = recordRecoveryDelegation(operation.id, { peer: delegatedPeer, command: "recovery resume" });
      if (display.json) { spawnRecovery(operation, true); console.log(JSON.stringify(publicOperation(operation), null, 2)); }
      else spawnRecovery(operation, false, humanRecovery(false) ? display.options : undefined);
    }
  }
