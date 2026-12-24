import { isCompiledCli } from "../self-command.ts";
import { terminalText } from "../console-state.ts";
import { usedClaudeHomes } from "../autonomy-homes.ts";
import { discoverClaudeHomes } from "../claude-homes.ts";
import { setupClaudeHomes } from "../setup-homes.ts";
import { setupResearchDefault } from "../setup-research.ts";
import { ACTION_POLICY_HOME_SCOPE_REFUSAL, parseActionPolicyDefaultArgs, setupActionPolicyDefault } from "../setup-action-policy.ts";
import { registerAconPlugin } from "../acon-register.ts";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../hub/config.ts";
import { hubHome } from "../../hub/project.ts";
import { Registry, registeredProjects } from "../../hub/registry.ts";
import { ACTION_POLICY_HOME_SCOPE_NOTICE, readMachineActionPolicyDefault } from "../../hub/action-policy-defaults.ts";
import { installHubSkills } from "../skills-install.ts";
import { installHubSkillsInJcodeHomes, jcodeSkillHomes } from "../../adapters/definitions/native-cli-jcode-home-init.ts";
import { createInterface } from "node:readline/promises";
import { assertLifecycleAvailable } from "../../hub/recovery-store.ts";
import { setupStartAgents } from "../start-agents-run.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, cliDir, cwd, delegatedPeer, dispatchCommand, identity, liveTest, printOutput, recoveryLauncherCurrent, setDoctorExit, startupDiagnostic, takeFlags } = context;
    const fail: CommandContext["fail"] = context.fail;
    // Keep these local names for the source fixture that pins the setup-to-doctor handoff.
    let doctorSetsExit: boolean = true;
    const commands = { doctor: () => { setDoctorExit(doctorSetsExit); return dispatchCommand("doctor"); } };
    let actionPolicyArgs: ReturnType<typeof parseActionPolicyDefaultArgs>;
    try { actionPolicyArgs = parseActionPolicyDefaultArgs(args); }
    catch (error) { return fail(`usage: ahub setup --action-policy-enabled true|false|unset; ${(error as Error).message}`); }
    if (actionPolicyArgs.provided) {
      if (identity.role !== "console" || liveTest || delegatedPeer || recoveryLauncherCurrent) return fail("only the person may choose the machine action-policy default; run ahub setup from your own terminal");
      if (actionPolicyArgs.rest.some(arg => arg !== "--yes")) return fail("--action-policy-enabled is a standalone machine-default choice; run ahub help setup, then rerun with only that choice; nothing was written");
      const home = hubHome();
      const registryFailure = (error: unknown): never => fail(`project registry could not be read (${error instanceof Error ? error.message : String(error)}); inspect and restore valid registry state, then rerun ahub setup; the machine preference was not changed`);
      let roots: string[];
      try { roots = [...registeredProjects(home).map(project => project.root), cwd]; }
      catch (error) { return registryFailure(error); }
      const initial = readMachineActionPolicyDefault(home, roots);
      if (initial.notice === ACTION_POLICY_HOME_SCOPE_NOTICE) return fail(`${ACTION_POLICY_HOME_SCOPE_REFUSAL}; see ahub help setup`);
      let registry: Registry;
      try { registry = new Registry(); }
      catch (error) { return registryFailure(error); }
      try {
        let currentRows;
        try { currentRows = registry.list(); }
        catch (error) { return registryFailure(error); }
        const currentRoots = [...currentRows.map(project => project.root), cwd];
        const expectedFingerprint = readMachineActionPolicyDefault(home, currentRoots).fingerprint;
        let line: string;
        try {
          line = registry.runtimeCaptureLocked(() => setupActionPolicyDefault(home, currentRoots, actionPolicyArgs.enabled, expectedFingerprint));
        } catch (error) {
          if (error instanceof Error && error.message === ACTION_POLICY_HOME_SCOPE_REFUSAL) return fail(`${error.message}; see ahub help setup`);
          if (error instanceof Error && error.message.startsWith("machine action-policy default is unsafe or changed;"))
            return fail("Machine action-policy default was not saved: the sidecar is unsafe or changed; inspect its ownership, mode and schema; nothing was written; see ahub help setup");
          return fail(`${error instanceof Error ? error.message : String(error)}; see ahub help setup`);
        }
        printOutput([[{ text: terminalText(line) }]], false);
      }
      finally { registry.close(); }
      return;
    }
    recoveryLauncherCurrent?.();
    assertLifecycleAvailable(cwd);
    const root = join(cliDir, "..", "..");
    if (args.includes("--research") && args.includes("--no-research")) fail("--research conflicts with --no-research; give one; nothing was written");
    const research = args.includes("--research") ? true : args.includes("--no-research") ? false : undefined;
    const setupFlags = takeFlags(args.filter(arg => !["--yes", "--research", "--no-research", "--undo"].includes(arg)), ["--agents"], []);
    if (setupFlags.rest.length) fail("usage: ahub setup [--yes] [--agents <a,b>] [--research|--no-research] [--undo] [--action-policy-enabled true|false|unset]");
    if (args.includes("--undo")) {
      if (research !== undefined || setupFlags.one["--agents"] !== undefined) fail("--undo removes the hub's own skill trees only; drop --research and --agents; nothing was written");
      // #1622: remove only the trees the hub wrote and nobody edited; a modified, foreign or linked tree is reported and kept.
      const undoReader = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
      try {
        await installHubSkills({ undo: true, yes: args.includes("--yes"),
          ask: async prompt => { try { return undoReader ? await undoReader.question(prompt) : null; } catch { return null; } },
          print: line => console.log(terminalText(line)) });
        // #1627 AC1b: the hub-owned jcode homes (the configured one and each instance's), under the same marker contract.
        await installHubSkillsInJcodeHomes({ undo: true, homes: jcodeSkillHomes(loadConfig(cwd), process.env), yes: args.includes("--yes"),
          ask: async prompt => { try { return undoReader ? await undoReader.question(prompt) : null; } catch { return null; } },
          print: line => console.log(terminalText(line)) });
      } finally { undoReader?.close(); }
      return;
    }
    if (isCompiledCli) {
      if (identity.role !== "console" || liveTest || delegatedPeer || recoveryLauncherCurrent)
        return fail("only the person may delegate full setup from the compiled CLI; run ahub setup in your own terminal; nothing was written");
      const { delegateUpgrade, npmSetup } = await import("../upgrade-coordinator.ts");
      try { process.exit(await delegateUpgrade(process.execPath, process.argv.slice(2), context.invokedFrom)); }
      catch (error) {
        // refusal:by-design world-action: install Bun before using the versioned npm command below.
        return fail(`${(error as Error).message}. Full setup needs the npm CLI package tree. asuite sync only places Suite-managed registrations and does not install the Claude plugin. With Bun installed, run: ${npmSetup()}`);
      }
    }
    if (research !== undefined && (liveTest || delegatedPeer || recoveryLauncherCurrent)) fail("the machine research default requires the person's own ahub setup; nothing was written");
    const registry = new Registry(), rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
    let machineRoots = [cwd];
    let homesFailed = false, homesFailure: unknown;
    try {
      const found = recoveryLauncherCurrent || delegatedPeer ? await discoverClaudeHomes({ home: homedir(), env: process.env }) : await usedClaudeHomes(registry, homedir(), process.env);
      for (const notice of found.notices) console.log(terminalText(notice));
      try {
        await setupClaudeHomes({ homes: found.homes, env: process.env, packageRoot: root, yes: args.includes("--yes"), hook: { instruction: true },
          interactive: !!rl,
          current: () => { recoveryLauncherCurrent?.(); assertLifecycleAvailable(cwd); },
          print: line => console.log(terminalText(line)), ask: async prompt => rl ? rl.question(prompt) : null,
          probe: (argv, options) => { recoveryLauncherCurrent?.(); const result = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", env: options.env, timeout: options.timeoutMs, maxBuffer: 1024 * 1024 }); recoveryLauncherCurrent?.(); return { status: result.status ?? -1, stdout: result.stdout ?? "" }; },
          run: async (argv, env) => { recoveryLauncherCurrent?.(); const result = spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit", env, timeout: 30_000 }); recoveryLauncherCurrent?.(); return result.status ?? -1; },
        });
      } catch (error) { homesFailed = true; homesFailure = error; }
      // #608: the one question about the default agent set, after the Claude homes and before doctor.
      if (!recoveryLauncherCurrent && !delegatedPeer) {
        assertLifecycleAvailable(cwd);
        const refused = await setupStartAgents({ home: hubHome(), roots: [...registry.list().map(row => row.root), cwd], ...(setupFlags.one["--agents"] !== undefined ? { flag: setupFlags.one["--agents"] } : {}), yes: args.includes("--yes"),
          ...(rl ? { ask: async (prompt: string) => { try { return await rl.question(prompt); } catch { return null; } } } : {}), print: line => console.log(terminalText(line)) });
        if (refused) fail(refused);
      }
      // #1622: the hub's own skills for every other installed agent host, under the marker contract.
      assertLifecycleAvailable(cwd);
      await installHubSkills({ source: join(root, "plugins", "agent-hub", "skills"), yes: args.includes("--yes"),
        ask: async prompt => { try { return rl ? await rl.question(prompt) : null; } catch { return null; } },
        print: line => console.log(terminalText(line)) });
      await installHubSkillsInJcodeHomes({ source: join(root, "plugins", "agent-hub", "skills"), homes: jcodeSkillHomes(loadConfig(cwd), process.env), yes: args.includes("--yes"),
        ask: async prompt => { try { return rl ? await rl.question(prompt) : null; } catch { return null; } },
        print: line => console.log(terminalText(line)) });
      if (research !== undefined) machineRoots = [...registry.list().map(row => row.root), cwd];
    } finally { registry.close(); rl?.close(); }
    if (homesFailed) fail(startupDiagnostic(homesFailure));
    try { if (research !== undefined) assertLifecycleAvailable(cwd); const line = setupResearchDefault(hubHome(), machineRoots, research); if (line) console.log(terminalText(line)); }
    catch (error) { return fail((error as Error).message); }
    // #935: register the acon console plugin (acon reads it at its next start; no acon install is needed for this).
    const acon = registerAconPlugin(hubHome(), join(root, "src", "ui", "plugin.ts"));
    console.log("error" in acon ? `acon plugin not registered: ${acon.error}` : acon.changed ? `acon plugin registered: ${acon.path}` : `acon plugin up to date: ${acon.path}`);
    if (recoveryLauncherCurrent) recoveryLauncherCurrent();
    else { doctorSetsExit = false; await commands.doctor!(); }
  }
