import { terminalText } from "../console-state.ts";
import { autonomyEnvironment, runAutonomy } from "../autonomy.ts";
import { readAutonomyDefaults, writeAutonomyDefaults } from "../../hub/autonomy-defaults.ts";
import { prepareAutonomyProject, runAllProjectAutonomy, type PreparedAutonomyProject } from "../autonomy-projects.ts";
import { offlineAutonomyStatus } from "../autonomy-offline.ts";
import { autonomyHomeStatus } from "../autonomy-homes.ts";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { ControlClient } from "../../hub/control-client.ts";
import { hubHome } from "../../hub/project.ts";
import { Registry } from "../../hub/registry.ts";
import { inspectProject } from "../../hub/lifecycle.ts";
import { createInterface } from "node:readline/promises";
import { assertLifecycleAvailable } from "../../hub/recovery-store.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, cliDir, connect, cwd, registeredProject, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    let hub: ControlClient | undefined;
    let prepared: PreparedAutonomyProject | undefined, previewToken: string | undefined;
    const registry = new Registry();
    const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
    try {
      const environment = autonomyEnvironment(process.env, !!process.stdin.isTTY), home = hubHome();
      if (args.includes("--all-projects")) {
        assertLifecycleAvailable(cwd);
        for (const project of registry.list()) assertLifecycleAvailable(project.root);
        await runAllProjectAutonomy(args, { home, environment, projects: registry.list(),
          prepare: (project, enabled) => prepareAutonomyProject(project, environment, enabled, registry),
          ask: async prompt => rl ? rl.question(prompt) : null, print: line => console.log(terminalText(line)),
        });
        return;
      }
      const roots = [...registry.list().map(project => project.root), cwd], defaults = readAutonomyDefaults(home, roots);
      const usage = await runAutonomy(args, {
        environment,
        request: async message => {
          if (message.action === "preview") {
            prepared?.close();
            prepared = await prepareAutonomyProject(registeredProject(), environment, true, registry);
            previewToken = randomUUID();
            return { ok: true, confirmation: previewToken, lines: prepared.lines };
          }
          if (message.action === "on") {
            if (!prepared || message.confirmation !== previewToken) return { ok: false, error: "autonomy preview is stale or missing" };
            previewToken = undefined;
            return { ok: true, lines: await prepared.apply() };
          }
          if (message.action === "off") {
            prepared = await prepareAutonomyProject(registeredProject(), environment, false, registry);
            return { ok: true, lines: await prepared.apply() };
          }
          const project = registry.list().find(row => row.root === cwd && row.stateDir === stateDir);
          if (project && (await inspectProject(project)).state === "stopped") return offlineAutonomyStatus(project, environment);
          hub ??= await connect(); return hub.request(message, 35_000);
        },
        ask: async prompt => { if (!rl) return null; try { return await rl.question(prompt); } catch { return null; } },
        print: line => console.log(terminalText(line)),
        contextLines: [...(defaults.notice ? [defaults.notice] : []), "On/off also changes this machine's autonomy default for new projects; --all-projects applies the change to every registered project."],
        confirmPrompt: "Apply this project's preset and this machine's autonomy default? [y/N] ",
        beforeApply: action => {
          assertLifecycleAvailable(cwd);
          if (action === "off" && defaults.fingerprint === "untrusted") console.log("Unsafe machine defaults are already ignored; their file was left unchanged.");
          else writeAutonomyDefaults(home, action === "on", defaults.fingerprint, roots);
          console.log(`Machine autonomy default: ${action}.`);
        },
        decorateStatus: async reply => {
          const machine = readAutonomyDefaults(home, roots);
          const profiles = await autonomyHomeStatus(registry, homedir(), process.env, join(cliDir, "..", ".."), (argv, options) => {
            const result = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", env: options.env, timeout: options.timeoutMs, maxBuffer: 1024 * 1024 });
            return { status: result.status ?? -1, stdout: result.stdout ?? "" };
          });
          return { ...reply, status: { ...(reply.status as Record<string, unknown>), machineDefault: { enabled: machine.enabled, ...(machine.notice ? { notice: machine.notice } : {}) }, claudeHomes: profiles.homes, claudeHomeDiscoveryComplete: profiles.complete, claudeHomeNotices: profiles.notices },
            lines: [...(reply.lines as string[]), `Machine autonomy default: ${machine.enabled ? "on" : "off"}.`, ...(machine.notice ? [machine.notice] : []), ...profiles.notices,
              ...profiles.homes.map(profile => `Claude home ${profile.home.path}: plugin ${profile.plugin.state}; hook ${profile.hook.state}. ${profile.hook.reason}`)] };
        },
      });
      if (usage) fail(usage);
    } finally { prepared?.close(); rl?.close(); hub?.close(); registry.close(); }
  }
