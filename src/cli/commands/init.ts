import { terminalText } from "../console-state.ts";
import { autonomyEnvironment } from "../autonomy.ts";
import { readAutonomyDefaults } from "../../hub/autonomy-defaults.ts";
import { readMachineActionPolicyDefault } from "../../hub/action-policy-defaults.ts";
import { inheritMachineAutonomy } from "../autonomy-projects.ts";
import { resolveProfile } from "../../hub/profiles.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { configRefusal } from "../../hub/config-trust.ts";
import { hubHome } from "../../hub/project.ts";
import { Registry, registeredProjects } from "../../hub/registry.ts";
import { actionPolicyInitPreview, actionPolicyPreviewNeeded, autonomyInheritanceChange, formatActionPolicyInitPreview, init, initNextSteps, initResearchDefault, withInitActionPolicy, withInitResearch, initSettingRows, planInit } from "../init.ts";
import { discoverInitChecks, withInitChecks } from "../init-required-checks.ts";
import { INIT_USAGE, parseInitSettings } from "../init-settings.ts";
import { installedPeers } from "../init-roles.ts";
import { GUIDE_TOOLS } from "../../hub/config-apply.ts";
import { promptGate, runInitPrompt, settingLines, shadowOffered, type InitAnswers } from "../init-prompt.ts";
import { loadPacks } from "../../hub/packs.ts";
import { provisionJcodeHome, homeNotice, stageJcodeHome } from "../../adapters/definitions/jcode-provision.ts";
import { jcodeHomeApplicable } from "../../adapters/definitions/native-cli-jcode-home-init.ts";
import { createInterface } from "node:readline/promises";
import { assertLifecycleAvailable } from "../../hub/recovery-store.ts";
import { inheritMachineStart } from "../start-agents-run.ts";
import { repoOf } from "../../hub/snapshots.ts";
import { errorLines } from "../error-format.ts";
import { asciiMarkers } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

function readInitActionPolicyDefault(cwd: string) {
  const home = hubHome();
  try {
    const roots = [...registeredProjects(home).map(project => project.root), cwd];
    return readMachineActionPolicyDefault(home, roots);
  } catch {
    return { enabled: true, source: "untrusted" as const, fingerprint: "untrusted", notice: "registered project roots could not be checked; the machine preference was not read" };
  }
}

export async function run(context: CommandContext) {
  const { args, cliDir, cwd, delegatedPeer, identity, initJcodeHome, liveTest, projectConfig, registeredProject, takeFlags, warn } = context;
  const fail: CommandContext["fail"] = context.fail;
  // #1065 T1: the settings flags come out first (a value flag takes the next word), then the older flags as before.
  let settings: ReturnType<typeof parseInitSettings>;
  try { settings = parseInitSettings(args); } catch (error) { return fail((error as Error).message); }
  const flags = takeFlags(settings.rest.filter(arg => arg !== "--dry-run" && arg !== "--json" && arg !== "--shadow" && arg !== "--release-guard" && arg !== "--yes" && arg !== "--no-jcode-home"), ["--profile"], []);
  if (flags.rest.length) fail(INIT_USAGE);
  // A pack is a project file in .agenthub/roles/<name>.pack.json (#513a); init resolves the name and refuses an unknown one with the profiles and packs it knows.
  let requestedProfile = flags.one["--profile"];
  const newProject = !existsSync(join(cwd, ".agenthub/config.json"));
  const initMachine = newProject ? readAutonomyDefaults(hubHome(), [cwd]) : undefined;
  const initActionPolicy = newProject ? readInitActionPolicyDefault(cwd) : undefined;
  if (initActionPolicy?.notice) warn(`Machine action-policy default ignored: ${initActionPolicy.notice}`);
  const actionPolicyPreview = initActionPolicy && actionPolicyPreviewNeeded(cwd, initActionPolicy) ? actionPolicyInitPreview(cwd, true, initActionPolicy) : undefined;
  let request = settings.request, asked = Object.keys(request.values).length > 0;
  let shadow = args.includes("--shadow"), releaseGuard = args.includes("--release-guard");
  // #1065 T2: a person at a terminal on a new project, with no flag that sets anything and no --yes, is asked each setting (init-prompt.ts). Every other run, including a delegated peer, a live test and any run
  // without a terminal, is never asked and gets defaults plus its flags. The gate is checked here, before any file is read or written, and --dry-run never prompts.
  const flagGiven = asked || settings.request.autonomy !== undefined || requestedProfile !== undefined || shadow || releaseGuard;
  if (promptGate({ newProject, flagGiven, yes: args.includes("--yes"), dryRun: args.includes("--dry-run"), stdinIsTTY: !!process.stdin.isTTY, stdoutIsTTY: !!process.stdout.isTTY, role: identity.role, delegated: !!delegatedPeer, liveTest })) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    // Ctrl-C closes the readline interface, which settles a pending question as null: the prompt ends with nothing written.
    const interrupted = new Promise<null>(done => rl.once("close", () => done(null)));
    const ask = (question: string): Promise<string | null> => Promise.race([rl.question(question).catch(() => null), interrupted]);
    const machine = readAutonomyDefaults(hubHome(), [cwd]);
    const preview = (answers: InitAnswers): string[] => {
      let planned = withInitResearch(cwd, answers.request, initMachine?.researchEnabled);
      if (initActionPolicy) planned = withInitActionPolicy(cwd, planned, initActionPolicy);
      const rows = initSettingRows(cwd, answers.profile, answers.shadow, answers.releaseGuard, planned);
      const plan = planInit(cwd, answers.profile, answers.shadow, answers.releaseGuard, planned);
      // The same autonomy-inheritance row `--dry-run` shows, from the one helper: a new project inherits the trusted machine preset after the writes unless the answer was off.
      const inherit = autonomyInheritanceChange(cwd, machine.enabled, answers.request.autonomy);
      if (inherit) plan.push(inherit);
      return [...plan.map(change => `${change.action} ${change.path}: ${change.reason}${change.managedBlock ? ` (managed block: ${change.managedBlock})` : ""}`), ...settingLines(rows), ...(actionPolicyPreview ? [formatActionPolicyInitPreview(actionPolicyPreview)] : [])];
    };
    let result: Awaited<ReturnType<typeof runInitPrompt>>;
    try {
      result = await runInitPrompt({ ask, print: line => console.log(terminalText(line)) },
        { ...(machine.startAgents ? { machineAgents: machine.startAgents } : {}), machineResearch: initResearchDefault(cwd, initMachine?.researchEnabled), installedPeers: installedPeers(), installedTools: GUIDE_TOOLS.filter(tool => Bun.which(tool)), packs: [...loadPacks(cwd).packs.keys()], discoverChecks: async () => (await discoverInitChecks(cwd)).names, shadowAvailable: shadowOffered(repoOf(cwd)) }, preview);
    }
    finally { rl.close(); }
    if (!result.ok) { if (result.reason === "refused") console.error(errorLines(`init: ${result.message}`, undefined, !!process.stderr.isTTY, asciiMarkers(process.env, process.argv.includes("--ascii"))).join("\n")); else warn(`init: ${result.reason === "interrupted" ? `interrupted: ${result.message}` : result.message}`); process.exitCode = result.reason === "refused" ? 1 : 0; return; }
    requestedProfile = result.answers.profile; request = result.answers.request; asked = Object.keys(request.values).length > 0; shadow = result.answers.shadow; releaseGuard = result.answers.releaseGuard;
  }
  request = withInitResearch(cwd, request, initMachine?.researchEnabled);
  if (initActionPolicy) {
    try { request = withInitActionPolicy(cwd, request, initActionPolicy); }
    catch (error) { return fail(`${error instanceof Error ? error.message : String(error)}; see ahub help init`); }
  }
  try { request = await withInitChecks(cwd, request); } catch (error) { return fail((error as Error).message); }
  for (const tool of GUIDE_TOOLS) {
    if (request.values[`tools.${tool}.enabled`] === true && !Bun.which(tool))
      warn(`${tool} was not found on this machine. To install it, run asuite install ${tool}.`);
  }
  // `--autonomy off` skips the machine inheritance on a new project; `inherit` is today's behaviour. Neither changes an existing project.
  const inheritAutonomy = newProject && request.autonomy !== "off";
  if (!newProject && request.autonomy !== undefined) warn("--autonomy applies to a new project only: this project already exists, so its autonomy settings are unchanged");
  if (args.includes("--no-jcode-home")) {
    const config = projectConfig();
    if (jcodeHomeApplicable(config, process.env, !!Bun.which(config.jcode_cmd[0] ?? "jcode")))
      warn("Jcode home setup skipped for this run only. A later daemon start may prepare the home. Set jcode_home_auto: false in .agenthub/config.local.json to opt out permanently.");
  }
  if (args.includes("--dry-run")) {
    const plan = planInit(cwd, requestedProfile, shadow, releaseGuard, request);
    const rows = initSettingRows(cwd, requestedProfile, shadow, releaseGuard, request);
    const defaults = readAutonomyDefaults(hubHome(), [cwd]);
    const inherit = inheritAutonomy ? autonomyInheritanceChange(cwd, defaults.enabled, request.autonomy) : undefined;
    if (inherit) plan.push(inherit);
    if (defaults.notice) warn(defaults.notice);
    // #1627 A: the hub-owned jcode home is part of the plan, never written by a dry run.
    const homePlan = args.includes("--no-jcode-home") ? undefined : initJcodeHome();
    if (homePlan?.applicable) for (const line of homePlan.lines) plan.push({ action: homePlan.plan?.exists ? "modify" : "create", path: homePlan.plan!.home, reason: line.trim() });
    const settingLines = rows.map(row => `  ${row.key}: ${row.from === undefined ? "(not set)" : JSON.stringify(row.from)} -> ${JSON.stringify(row.to)} (${row.file})`);
    if (actionPolicyPreview) settingLines.push(formatActionPolicyInitPreview(actionPolicyPreview));
    // A machine action-policy preference adds actionPolicy to the JSON object, even without a settings flag.
    // #2271: the inventory notes are not file actions: JSON keeps its change rows exact and the notes go to stderr.
    if (args.includes("--json")) {
      if (homePlan?.applicable) for (const line of homePlan.diagnostics) warn(`note:${line}`);
      if (actionPolicyPreview) {
        return console.log(JSON.stringify(asked ? { changes: plan, settings: rows, actionPolicy: actionPolicyPreview } : { changes: plan, actionPolicy: actionPolicyPreview }, null, 2));
      }
      return console.log(JSON.stringify(asked ? { changes: plan, settings: rows } : plan, null, 2));
    }
    return console.log([...plan.map(change => `${change.action} ${change.path}: ${change.reason}${change.managedBlock ? ` (managed block: ${change.managedBlock})` : ""}`), ...settingLines, ...(homePlan?.applicable ? homePlan.diagnostics.map(line => `note:${line}`) : [])].join("\n") || "already up to date");
  }
  assertLifecycleAvailable(cwd);
  if (inheritAutonomy && delegatedPeer && readAutonomyDefaults(hubHome(), [cwd]).enabled) fail("machine autonomy inheritance is person-only; delegated live tests cannot apply it (ahub init --autonomy off skips it)");
  let changed: string[], nextSteps: string[];
  try { nextSteps = initNextSteps(cwd, request); changed = init(cwd, requestedProfile, shadow, releaseGuard, request); } catch (error) { return fail((error as Error).message); }
  const project = registeredProject();
  console.log(changed.length ? changed.map((p) => `${existsSync(p) ? "wrote" : "removed"} ${p}`).join("\n") : "already up to date");
  // #1627 A: the hub-owned jcode home, after the project files exist. The person's own home is never written; a rerun reports drift only.
  if (!args.includes("--no-jcode-home")) {
    const homeInit = initJcodeHome();
    if (homeInit.missingConfigured) {
      for (const line of homeInit.diagnostics) warn(terminalText(line.trim()));
      process.exitCode = 1;
    } else if (homeInit.applicable && homeInit.plan) {
      for (const line of [...homeInit.lines, ...homeInit.diagnostics]) console.log(terminalText(line));
      const current = projectConfig(), { home } = homeInit.plan;
      if (jcodeHomeApplicable(current, process.env, true) && !delegatedPeer && !liveTest) {
        const refusal = configRefusal(cwd, "config.local.json");
        if (refusal) {
          warn(`jcode_home was not written: ${refusal}. Keep config.local.json untracked.`);
          process.exitCode = 1;
        } else if (await context.healthy()) {
          const hub = await context.connect();
          try {
            const response = await hub.request({ t: "jcode_home_init" }, 60_000);
            if (!response.ok) {
              const reason = typeof response.error === "string" ? response.error.slice(0, 1024) : "setup refused";
              warn(terminalText(`Jcode home: ${reason}. Check ahub status before retrying ahub init.`));
              process.exitCode = 1;
            } else if (response.reason) {
              const notice = homeNotice(response.reason, cwd, home);
              warn(terminalText(`Jcode home: ${notice.reason}. ${notice.command}`));
            }
          } catch {
            warn("Jcode home setup was not confirmed and may still be running. Check ahub status before retrying.");
            process.exitCode = 1;
          } finally { hub.close(); }
        } else {
          const result = await provisionJcodeHome(homeInit.plan, current, join(cliDir, "..", "..", "plugins", "agent-hub", "skills"), cwd);
          if (result === "ready") {
            try { stageJcodeHome(cwd, homeInit.plan); context.printOutput([[{ text: terminalText(`jcode_home now points at ${home}`) }]], false); }
            catch (error) { warn((error as Error).message); process.exitCode = 1; }
          } else {
            const notice = homeNotice(result, cwd, home);
            warn(terminalText(`jcode home drift: ${notice.reason}. ${notice.command}`));
          }
        }
      }
    }
  }
  if (newProject) {
    if (inheritAutonomy) {
      const registry = new Registry();
      try { for (const line of await inheritMachineAutonomy(project, hubHome(), autonomyEnvironment(process.env, !!process.stdin.isTTY), registry)) console.log(terminalText(line)); }
      finally { registry.close(); }
    }
    // #608: the machine's default agent set, copied the same way (person-only: a delegated live test never inherits it). An explicit --agents is already in config.local.json, so it wins.
    if (!delegatedPeer) { const roots = (() => { const r = new Registry(); try { return r.list().map(row => row.root); } finally { r.close(); } })(); for (const line of inheritMachineStart(cwd, hubHome(), [...roots, cwd])) console.log(terminalText(line)); }
  }
  const config = projectConfig(), examples = resolveProfile(config.profile, config.profile_overrides).example_checks;
  if (examples.length) console.log(terminalText("Example checks (advisory):\n" + examples.map(example => "- " + example).join("\n")));
  console.log(nextSteps.join("\n"));
}
