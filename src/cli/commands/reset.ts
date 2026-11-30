import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Registry } from "../../hub/registry.ts";
import { inspectProject, stopProject } from "../../hub/lifecycle.ts";
import { processSignature } from "../../pi/process-signature.ts";
import { registeredProjects } from "../upgrade.ts";
import { asciiMarkers } from "../console-state.ts";
import { archiveProblem, archiveState, damagedState, failureText, MANIFEST, planReset, resetLines, resetRuntime, startState, type ResetPlan } from "../reset.ts";
import { RESET_KEPT, RESET_MEMORY, renderLifecycleReceipt, renderResetPlan } from "../reset-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, cwd, hubManifest, liveManifest, matchingProject, printOutput, resetLockFree, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    if (args.some((a) => !["--all", "--yes"].includes(a))) fail("usage: ahub reset [--all] [--yes]");
    const all = args.includes("--all");
    resetLockFree();
    // Registered with another state directory: `ahub up` here would register the default one and orphan that state.
    const elsewhere = registeredProjects().find((p) => p.root === cwd);
    const project = matchingProject() ?? fail(hubManifest() ? "hub has no matching registration; use its matching CLI to stop it; nothing was changed"
      : elsewhere ? `this project is registered with the state directory ${elsewhere.stateDir}; run ahub --project ${elsewhere.id} reset; nothing was changed`
        : "no registration matches this project and state directory; nothing was changed (ahub up registers it)");
    if (!existsSync(stateDir)) return printOutput(renderLifecycleReceipt({ lines: ["no state directory; nothing to reset"] }), false);
    // A state directory elsewhere (AGENTHUB_STATE_DIR, or a symlink) would cross file systems or pull outside state
    // into the project tree.
    if (all && stateDir !== join(cwd, ".agenthub", "state")) fail(`--all moves only ${join(cwd, ".agenthub", "state")}; this project's state is in ${stateDir}: stop the hub and archive it by hand; nothing was changed`);
    const unsafe = all ? archiveProblem(cwd, stateDir) : undefined;
    if (unsafe) fail(`${unsafe}; nothing was changed`);
    const live = await inspectProject(project);
    if (!["stopped", "running", "stopping"].includes(live.state)) fail(`${live.error ?? `hub is ${live.state}`}; nothing was changed`);
    const recovery = live.status?.recovery as { operationId?: string; phase?: string } | undefined;
    if (recovery?.operationId && recovery.phase !== "released") fail(`recovery operation ${recovery.operationId} is open in this hub; nothing was changed`);
    const ascii = asciiMarkers(process.env);
    if (!args.includes("--yes")) {
      // Planned only for the dry run: `--all --yes` archives a state directory it cannot read as it is.
      let plan: ResetPlan | undefined, unread: string | undefined;
      try { plan = planReset(stateDir, project.id); }
      catch (error) {
        if (!all) fail(`cannot read the state (${failureText(error)}); nothing was changed${damagedState(error) ? "; ahub reset --all --yes archives it as it is" : ""}`);
        unread = failureText(error);
      }
      const stale = live.state === "stopped" && !all ? MANIFEST.filter((name) => existsSync(join(stateDir, name))) : [];
      return printOutput(renderResetPlan({ all, state: live.state, stateDir, archive: join(cwd, ".agenthub", "archive"),
        projectId: project.id, plan, unread, stale }, undefined, undefined, ascii), false);
    }
    await stopProject(project);
    let receiptStarted = false;
    const receipt = (...lines: string[]) => {
      printOutput(renderLifecycleReceipt({ ...(receiptStarted ? {} : { title: all ? "Reset --all" : "Reset" }), lines }, undefined, undefined, ascii), false);
      receiptStarted = true;
    };
    if (live.state !== "stopped") receipt("hub stopped");
    // Hold the claim a daemon takes to run: a hub started after the stop holds it (refused here), and none can start
    // while the reset acts. A reset that dies leaves a claim with a dead pid, which the next start takes over.
    const registry = new Registry();
    // The prefix tells a concurrent reset's claim from a daemon's.
    const claim = `reset-${randomUUID()}`;
    try {
      if (!registry.claim(project.id, claim, process.pid, processSignature(process.pid))) {
        const holder = registry.get(project.id);
        throw new Error(holder?.instanceId?.startsWith("reset-") ? `another ahub reset of this project is running (pid ${holder.pid}); nothing was reset` : "a hub started after the stop; nothing was reset, run ahub reset again");
      }
      if (liveManifest()) throw new Error("a hub started after the stop; nothing was reset, run ahub reset again");
      // A recovery that took this project's hold after the first check must not run beside its reset.
      resetLockFree();
      if (all) {
        let archived: string;
        try { archived = archiveState(cwd, stateDir); }
        catch (error) { throw new Error(`the hub is stopped; nothing was moved: ${failureText(error)}`); }
        receipt(`moved the state directory to ${archived}`);
        try { startState(stateDir, archived); }
        catch (error) { throw new Error(`${(error as Error).message}; the state directory is archived at ${archived}: create ${stateDir} (0700) and copy project.json from the archive`); }
        receipt(`the new state directory holds only project.json (to restore: ahub kill, move ${stateDir} into ${join(cwd, ".agenthub", "archive")}/, then move the archive back to ${stateDir})`);
      } else {
        let result: ReturnType<typeof resetRuntime>;
        try { result = resetRuntime(stateDir, project); }
        catch (error) {
          throw new Error(`${failureText(error)}; the hub is stopped and the reset is incomplete: ${damagedState(error) ? "the state cannot be read, so a rerun fails the same way; ahub reset --all --yes archives it as it is" : "run ahub reset --yes again to finish it"}`);
        }
        receipt(`settled ${result.settled.length} deliveries as discard with reason "reset"`);
        for (const line of resetLines(result.plan).slice(1)) receipt(`cleared ${line}`);
        if (result.stale.length) receipt(`removed the manifest a hub left when it did not stop cleanly: ${result.stale.join(", ")}`);
        receipt(RESET_KEPT);
      }
    } finally { registry.release(project.id, claim); registry.close(); }
    receipt(RESET_MEMORY);
    receipt("Claude Code sessions attached to this hub lost their hub session: relaunch them with ahub claude");
  }
