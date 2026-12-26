import { jcodeHomeGuidance } from "../../adapters/definitions/jcode-provision.ts";
import { runtimePruneHealth } from "../../hub/runtime-prune-health.ts";
import { kimiSourceRow } from "../../hub/budget-notes.ts";
import { agentVersions, piInstallReport } from "../agents.ts";
import { assessVersion, COMPAT, configuredCommands } from "../../adapters/compat.ts";
import { readInstanceRoleConfig, readInstanceConfigLayers, readStartupInstanceConfig } from "../../hub/instance-config.ts";
import { rosterAllows } from "../../hub/roster.ts";
import { projectSettings } from "../../hub/settings.ts";
import { resolveSettledRoles } from "../../hub/settled-roles.ts";
import { definitionOf, DOCTOR_TOOL_PROBES, DOCTOR_MEMORY_CAPTURE_PEERS, DOCTOR_PLUGIN_PROBE, nativeDoctorCheck, nativeMemoryCaptureRow, nativeMemoryReplacementPreview, nativeDoctorRecoveryIdentity, nativeDoctorOptionalProbes } from "../../adapters/registry.ts";
import { autonomyHomeStatus } from "../autonomy-homes.ts";
import { removeGatewayPin } from "../gateway-pin.ts";
import { shellQuote } from "../shell-quote.ts";
import { catalogAssignments, loadRoleCatalog, selectedRoles } from "../../hub/roles.ts";
import { verifiedJcodeCommand } from "../../adapters/jcode.ts";
import { jcodeMcpReport } from "../jcode-mcp.ts";
import { jcodeOwnHome, sameJcodeHome } from "../../adapters/definitions/native-cli-jcode-home.ts";
import { rolesRow, reviewerRoleRow } from "../role-doctor.ts";
import { isSuiteMemoryMcp } from "../doctor-memory-mcp.ts";
import { peerPreviewAlternative } from "../identity.ts";
import { classListRow, loadRouting } from "../../hub/routing.ts";
import { spawnSync } from "node:child_process";
import { orcaDoctorRow, orcaProbeRunner, readOrcaProbe } from "../orca-probe.ts";
import { orcaExecutable } from "../terminal-recovery.ts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readControl } from "../../hub/control-client.ts";
import { loadConfig } from "../../hub/config.ts";
import { piMaxStepsWarning } from "../pi-steps-warning.ts";
import { pullRegistrationChecks } from "../../adapters/presets.ts";
import { Registry } from "../../hub/registry.ts";
import { GatewayInventoryError, OmniRoute } from "../../omniroute/client.ts";
import { planInit, sharedConfigRow } from "../init.ts";
import { HUB_SKILL_NAMES, hubSkillsPresent, parseList, type InstalledPlugin } from "../setup.ts";
import { skillHostStates, skillRepairs, skillStateRow } from "../skills-install.ts";
import { jcodeHomeSkillStates, jcodeSkillHomes } from "../../adapters/definitions/native-cli-jcode-home-init.ts";
import { setupInspection } from "../upgrade-coordinator.ts";
import { VERSION } from "../../version.ts";
import { doctorPlugin, runtimeVersionWarnings } from "../runtime-version-warning.ts";
import { inspectMlx } from "../../models/mlx.ts";
import { type PeerRow } from "../status-lines.ts";
import { memoryStaleAnchorsCommand } from "../memory.ts";
import { formatMemoryStaleAnchors } from "../../hub/memory-stale-anchors.ts";
import { AGENT_MEM_REFUSAL, AGENT_MEM_VERSION } from "../../hub/memory-profile.ts";
import { hubMemoryRow } from "../doctor-memory-profile.ts";
import { asciiMarkers } from "../console-state.ts";
import { renderDoctor, renderOrphanCleanup, type DoctorCheck } from "../output.ts";
import { readSdlcFile, sdlcDoctorRow } from "../sdlc-doctor.ts";
import type { SdlcCheckReport } from "../../hub/sdlc-check.ts";
import type { CommandContext } from "../command-context.ts";

/** The repair clause of the hub skills row: one command per owner that has something to repair. */
function repairText(repairs: { suite: boolean; setup: boolean; path?: string }, cwd: string, repair: string): string {
  const setup = repairs.setup || (!repairs.suite && !repairs.path) ? `; repair: cd ${shellQuote(cwd)} && ${repair}` : "";
  const suite = repairs.suite ? "; suite-linked skills repair: run `asuite sync --tools ahub --apply`; if asuite refuses the link (no placement receipt), the link was not placed by asuite: remove it and rerun the sync" : "";
  const path = repairs.path ? `; running ahub ${VERSION} differs from the suite-installed ${repairs.path}: put the asuite user bin first on PATH and restart the hub` : "";
  return repairs.path ? `${path}${setup ? `${setup} (run it with the ahub you just put first on PATH)` : ""}${suite}` : `${setup}${suite}`;
}

export async function run(context: CommandContext) {
    const { args, cliDir, connect, cwd, doctorSetsExit, healthy, identity, inspectDoctorRouting, orphanDoctor, outputOptions, printOutput, readMemorySetup, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    if (args.includes("--preview-managed-routes")) {
      const [action, ...roots] = context.outputArguments();
      if (action !== "--preview-managed-routes") fail("usage: ahub doctor --preview-managed-routes <project-dir>... [--json]");
      const { managedRoutesPreview } = await import("../managed-routes.ts");
      return managedRoutesPreview(roots, context);
    }
    if (args[0] === "--remove-gateway-pin") {
      const roots = args.slice(1);
      if (identity.role !== "console" || !roots.length || roots.some(dir => !dir || dir.startsWith("-")))
        fail("The person runs ahub doctor --remove-gateway-pin with one or more project directories.");
      for (const dir of roots) {
        const root = resolve(dir);
        const backup = removeGatewayPin(root);
        const text = backup ? `Removed omniroute.urls from ${shellQuote(root)}. Backup: ${shellQuote(backup)}` : `No local pin in ${shellQuote(root)}`;
        printOutput([[{ text }]], outputOptions().color);
      }
      return;
    }
    const options = outputOptions();
    if (args.includes("--stale-anchors")) {
      if (args.some(arg => arg !== "--stale-anchors" && arg !== "--json")) fail("usage: ahub doctor --stale-anchors [--json]");
      const report = await memoryStaleAnchorsCommand(cwd, { stateDir });
      console.log(options.json ? JSON.stringify(report, null, 2) : formatMemoryStaleAnchors(report));
      return;
    }
    if (args.includes("--orphans")) {
      if(identity.role==="tools" && args.includes("--kill")) {
        // #812: the conductor's shell asks the hub to stop its own orphan; #899: the answer prints for a person unless --json.
        // #2245: the refusal names the preview this caller may run (`--kill` is the apply flag, so the line drops it).
        const hub=await connect();
        try {
          const result=await hub.request({t:"conductor_operational",op:"orphans"},10_000);
          if(result.ok!==true)fail(String(result.error??"orphan inspection unavailable"),result.refusalAudited===true,result.authorityRefused,peerPreviewAlternative("doctor",args));
          if (options.json) console.log(JSON.stringify(result,null,2));
          else printOutput(renderOrphanCleanup(result, options.columns), options.color);
        } finally{hub.close();}
        return;
      }
      // #2245: a preview starts no process, so an agent shell lists the registrations without probing their pids; a person's shell still reads them.
      return orphanDoctor(args.includes("--kill"), options, identity.role !== "tools");
    }
    const version = (bin: string) => {
      const res = spawnSync(bin, ["--version"], { encoding: "utf8" });
      return res.status === 0 ? res.stdout.trim().split("\n")[0]! : undefined;
    };
    const checks: DoctorCheck[] = [];
    const row = (ok: boolean | undefined, name: string, detail: string) => { checks.push(nativeDoctorCheck(ok, name, detail)); };

    try {
      for (const check of runtimePruneHealth()) row(check.ok, check.name, check.detail);
      // #1399: a project initialised by an older ahub keeps that version's instruction block until init runs again; doctor says so with the command.
      try {
        const stale = planInit(cwd).some(change => change.path === join(cwd, "AGENTS.md"));
        row(stale ? undefined : true, "hub instructions", // a warning, never a failure: doctor's exit code stays what it was for a project that has not refreshed yet
           stale ? `the managed block in AGENTS.md differs from this ahub version; preview with: cd ${cwd} && ahub init --dry-run; apply with: cd ${cwd} && ahub init --yes (text outside the markers is kept), then commit AGENTS.md` : "AGENTS.md managed block matches this ahub version");
      } catch (error) { row(false, "hub instructions", `AGENTS.md could not be checked: ${error instanceof Error ? error.message : "unknown error"}; run ahub init --dry-run to see why`); }
      // #1411 T2: a warning, never a failure, like the row above.
      try { const shared = sharedConfigRow(cwd); if (shared) row(shared.ok, "shared config", shared.detail); }
      catch (error) { row(undefined, "shared config", `could not be checked: ${error instanceof Error ? error.message : "unknown error"}`); }
      // #1408 R2: who holds conductor, planner and reviewer as the loader settled them, and a conductor the loader ignored. A warning, never a failure, like the rows above.
      try {
        const layers = readInstanceConfigLayers(cwd), config = loadConfig(cwd, layers), scope = readStartupInstanceConfig(cwd, layers);
        const rostered = (peer: string) => rosterAllows(config.roster, peer, config.pi.enabled, scope.instances, scope.catalog, !!scope.adapter_modules?.length);
        const eligible = projectSettings(scope.instances, scope.catalog).find(def => def.key === "planner")?.values ?? [];
        const { roles } = resolveSettledRoles(config.roles, config.planner, rostered, peer => eligible.includes(peer));
        const declared: Record<string, string[]> = {}, modes: Record<string, "tui" | "headless"> = {};
        // The start mode the loader reads: the raw peers.<peer>.start_mode, a later layer winning, so doctor and the loader cannot disagree for an instance peer.
        for (const layer of layers) { const peers = layer.raw.peers; if (peers && typeof peers === "object" && !Array.isArray(peers)) for (const [peer, block] of Object.entries(peers as Record<string, unknown>)) { const mode = block && typeof block === "object" ? (block as { start_mode?: unknown }).start_mode : undefined; if (mode === "tui" || mode === "headless") modes[peer] = mode; } }
        for (const layer of layers) if (layer.raw.roles && typeof layer.raw.roles === "object" && !Array.isArray(layer.raw.roles)) for (const [peer, list] of Object.entries(layer.raw.roles as Record<string, unknown>)) if (Array.isArray(list)) declared[peer] = list.filter((role): role is string => typeof role === "string");
        const result = rolesRow({ roles, declared: Object.keys(declared).length ? declared : undefined, startMode: peer => modes[peer], rostered });
        row(result.ok, "roles", result.detail);
        // #2004 item 4: the reviewer role stays valid and is audit-only, so a holder gets an informational row, never a warning.
        const audit = reviewerRoleRow(roles);
        if (audit) row(true, "reviewer role", audit);
      } catch (error) { row(undefined, "roles", `could not be checked: ${error instanceof Error ? error.message : "unknown error"}`); }
      const catalog = loadRoleCatalog(cwd);
      for (const error of catalog.errors) row(false, "catalog role", `${error.id}: ${error.reason}`);
      try {
        const config = loadConfig(cwd), assigned = catalogAssignments(config.catalog_roles);
        for (const peer of Object.keys(assigned)) selectedRoles(peer, config.roles, assigned, catalog);
      } catch { row(false, "catalog roles", "invalid assignment id, shape or flow base"); }
      // #1626 C: a rostered peer that can implement but sits in no class list never gets a task from routing. A warning, like the rows above.
      try {
        const config = loadConfig(cwd), scope = readInstanceRoleConfig(cwd);
        const roster = (peer: string) => rosterAllows(config.roster, peer, config.pi.enabled, scope.instances, scope.catalog);
        const implementers = [...new Set([...Object.keys(config.roles), ...Object.keys(config.roster)])]
          .filter(peer => roster(peer) && ((config.roles[peer] ?? []).includes("implementer") || [...(definitionOf(peer, scope.instances)?.roles ?? [])].includes("implementer")))
          .sort();
        const file = join(cwd, ".agenthub", "routing.toml");
        const routing = loadRouting(cwd);
        const result = classListRow(implementers, routing, file, existsSync(file));
        for (const [id, route] of Object.entries(routing.hub_routes ?? {})) {
          if (route.decision_mode === "enforce") row(true, "adec route", `${JSON.stringify(id)}: enforce`);
        }
        // An advisory row, so it warns rather than failing: only a row the person must repair is a fail.
        checks.push({ name: "routing classes", section: "Config", level: result.ok === undefined ? "warn" : result.ok ? "ok" : "fail", detail: result.detail });
      } catch (error) { row(undefined, "routing classes", `could not be checked: ${error instanceof Error ? error.message : "unknown error"}`); }
      // #1967 T3: a warning, never a failure, like the rows above.
      const stepsWarning = piMaxStepsWarning(cwd);
      if (stepsWarning) row(undefined, "pi max_steps", stepsWarning);
      for (const bin of DOCTOR_TOOL_PROBES) {
        const v = version(bin);
        row(!!v, bin, v ?? "not found on PATH");
      }
      const up = await healthy();
      let daemonVersion: unknown;
      row(up, "ahub daemon", up ? readControl(stateDir)!.url : "not running (ahub up)");
      if (up) {
        const hub = await connect();
        try {
          const { status } = await hub.request({ t: "status" });
          if (status.serving) row(undefined, "daemon serving", JSON.stringify(status.serving));
          if (status.jcodeHomeReason) row(false, "Jcode home", jcodeHomeGuidance(cwd, status.jcodeHomeReason));
          daemonVersion = status.version; // Authenticated reply, never the unauthenticated disk manifest.
          const pending = Object.values(status.peers as Record<string, PeerRow>).reduce((n, peer) => n + (peer.needsReview ?? 0), 0);
          row(!status.deliveryError && pending === 0, "delivery recovery", status.deliveryError ?? (pending ? `${pending} deliveries need review; run ahub queue list` : "journal healthy; no deliveries need review"));
          // #2155 AC2: an unbound hub names its cause and next step here too, and keeps its designed fail-open state a warning.
          const hubMemory = hubMemoryRow(status.memoryProfile);
          if (hubMemory) row(hubMemory.ok, hubMemory.name, hubMemory.detail);
          // #285 AC10: where Kimi's number comes from, and whether the hub can trust it right now. An older hub answers without `kimiSource`: no row, not a failure.
          const quota = await hub.request({ t: "budget" });
          const kimiRow = quota.ok ? kimiSourceRow(quota.kimiSource) : undefined;
          if (kimiRow) row(kimiRow.ok, "kimi usage source", kimiRow.detail);
          const observed = await hub.request({ t: "recovery", op: "inspect", expectedInstanceId: status.instanceId });
          for (const peer of Object.values(observed.recovery?.peers ?? {}) as { id: string; state: string; sessionId?: string; threadId?: string }[]) {
            const check = nativeDoctorRecoveryIdentity(peer);
            if (check) row(check.ok, check.name, check.detail);
          }
        } finally { hub.close(); }
      }
      const plugins = parseList<InstalledPlugin>(spawnSync(DOCTOR_PLUGIN_PROBE.command, [...DOCTOR_PLUGIN_PROBE.argv], { encoding: "utf8" }).stdout ?? "");
      const plugin = doctorPlugin(plugins, join(cliDir, "..", ".."), daemonVersion);
      const { repair, coordinator } = setupInspection(daemonVersion);
      row(plugin.state === "current", DOCTOR_PLUGIN_PROBE.name, plugin.state === "missing" ? `missing: run ${repair}` : plugin.state === "current" ? `agent-hub@agent-hub ${plugin.version}` : `agent-hub@agent-hub is stale (${plugin.why}): run ${repair}`);
      // #1622: one row for the hub's own skills, in the Claude plugin and on every other installed host; a tree the hub will not touch is a warning.
      const skillsPresent = hubSkillsPresent(plugins);
      const hostStates = skillHostStates({ home: homedir(), env: process.env }, HUB_SKILL_NAMES);
      const hostSkills = skillStateRow(hostStates);
      const repairs = skillRepairs(hostStates);
      const claudeSkills = skillsPresent ? "Claude plugin skills present" : `missing from Claude user plugin; repair: cd ${shellQuote(cwd)} && ${plugin.state === "missing" ? repair : `claude plugin uninstall agent-hub@agent-hub --scope user && ${repair}`}`;
      const hostRepair = hostSkills.ok === false ? repairText(repairs, cwd, repair) : "";
      // #1627 AC1b: the hub-owned jcode homes carry the skills too; a missing or stale tree there is the same repair.
      const ownedHomes = jcodeHomeSkillStates(jcodeSkillHomes(loadConfig(cwd), process.env), HUB_SKILL_NAMES);
      const ownedBad = ownedHomes.filter(state => state.state === "missing" || state.state === "stale" || state.state === "failed" || state.suiteStale);
      const ownedText = ownedHomes.length ? `; hub-owned jcode ${ownedHomes.map(state => `${state.home} ${state.state}`).join(", ")}${ownedBad.length ? repairText(skillRepairs(ownedBad), cwd, repair) : ""}` : "";
      row(skillsPresent ? (ownedBad.length ? false : hostSkills.ok) : false, "hub skills", `${claudeSkills}; ${hostSkills.detail}${hostRepair}${ownedText}`);
      let profileRegistry: Registry | undefined;
      try {
        profileRegistry = new Registry();
        const profiles = await autonomyHomeStatus(profileRegistry, homedir(), process.env, join(cliDir, "..", ".."), (argv, options) => {
          const result = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", env: options.env, timeout: options.timeoutMs, maxBuffer: 1024 * 1024 });
          return { status: result.status ?? -1, stdout: result.stdout ?? "" };
        }, { instruction: true, coordinator });
        for (const profile of profiles.homes) {
          const installed = profile.hook.state === "installed";
          const scoped = `CLAUDE_CONFIG_DIR=${shellQuote(profile.home.path)} ${repair}`;
          const reason = profile.hook.reason.replace("run ahub setup", () => `run ${scoped}`);
          // A legacy guard still counts as installed. Surface its instruction failure separately.
          if (profile.hook.outdated && !installed) checks.push({ name: `Claude instruction hooks: ${profile.home.path}`, section: "Hub", level: "warn", detail: reason });
          checks.push({ name: `Claude profile hook: ${profile.home.path}`, section: "Hub", level: installed || profile.hook.outdated ? "ok" : "warn",
            detail: installed || reason.includes(scoped) ? reason : `${reason} Run ${scoped}.` });
        }
        if (!profiles.complete) checks.push({ name: "Claude profile discovery", section: "Hub", level: "unknown",
          detail: profiles.notices.join("; ") || "Claude profile discovery is incomplete; inspect the registered projects and selected homes before setup." });
      } catch {
        checks.push({ name: "Claude profile discovery", section: "Hub", level: "unknown", detail: "Claude profile inventory is unavailable; inspect the machine registry and selected homes before setup." });
      } finally { profileRegistry?.close(); }
      if (up) checks.push(...runtimeVersionWarnings(daemonVersion, VERSION, plugin.state === "missing" ? undefined : plugin.version, {}, repair));

      // #1856 T2 AC2: one offline row; the hub answers from its own state and no GitHub read runs.
      try {
        let offline: SdlcCheckReport | undefined;
        if (up) {
          const sdlcHub = await connect();
          try { const reply = await sdlcHub.request({ t: "sdlc", op: "check", offline: true }, 10_000); if (reply.ok) offline = reply as unknown as SdlcCheckReport; }
          finally { sdlcHub.close(); }
        }
        checks.push(sdlcDoctorRow({ ...(offline ? { report: offline } : {}), file: readSdlcFile(cwd, VERSION), hubUp: up }));
      } catch (error) { row(undefined, "sdlc", `could not be checked: ${error instanceof Error ? error.message : "unknown error"}; run ahub sdlc check`); }
      const config = loadConfig(cwd);
      row(!config.ignored, "config", config.ignored ? `${config.ignored.join("; ")} (move them to .agenthub/config.local.json)` : "no machine-local field ignored");
      for (const line of config.releasePolicyNotices ?? []) row(false, "release policy", line);
      // The review table is in every default file before 0.63.0 and can still carry settings a project uses, so it is a note, not a failed check (#2004).
      for (const line of config.retired ?? []) row(line.startsWith("[classes.review]") ? undefined : false, "retired setting", line);
      const { routing, errors: routingErrors } = inspectDoctorRouting(cwd);
      for (const error of routingErrors) row(false, "routing", error);
      for (const probe of nativeDoctorOptionalProbes(config)) {
        if (probe.kind === "source-identity") row(verifiedJcodeCommand(probe.command, cwd), probe.name, probe.detail);
        else if (probe.kind === "jcode-mcp") {
          const report = jcodeMcpReport(cwd, probe.home, { allow: probe.allow ?? [], inheritedHome: sameJcodeHome(probe.home, jcodeOwnHome(process.env)) });
          row(report.refused.length || report.lines.some(line => line.startsWith("unreadable")) ? false : true, probe.name,
            report.lines.length ? [...report.lines, ...(report.lines.some(line => line.startsWith("unreadable")) ? ["inspect the file named, replace a link or repair its JSON, then rerun ahub doctor"] : []), ...(report.refused.length ? [`jcode has no switch to choose them: remove them from the file named, use another JCODE_HOME, or append one deliberately selected name to ${probe.setting ?? "jcode_mcp_allow"} in .agenthub/config.local.json (a name-only preference)`] : [])].join("; ") : "none besides the hub's own");
        } else {
          const verdict = assessVersion(probe.compat, COMPAT[probe.compat].parse(version(probe.command[0]!) ?? ""));
          row(verdict.ok ? verdict.state === "verified" || undefined : false, probe.name, verdict.ok ? verdict.note ?? probe.confirmed : `${probe.unconfirmed}: ${verdict.reason}`);
        }
      }
      // #691: one line for each installed gated CLI that is not on a verified version.
      for (const agent of agentVersions(configuredCommands(config))) {
        if (agent.executable && !(agent.verdict.ok && agent.verdict.state === "verified")) row(agent.verdict.ok ? undefined : false, `${agent.id} version`, agent.verdict.ok ? agent.verdict.note ?? agent.verdict.state : agent.verdict.reason);
      }
      const piInstall = piInstallReport();
      row(true, "Pi install", piInstall.detail);
      if (piInstall.command) row(undefined, "Pi install command", piInstall.command);
      // #1808 T4: when Orca is installed, a read-only shape check of the answers the upgrade recovery reads (names and types, never a value); it never refuses anything.
      const orca = Bun.which(orcaExecutable());
      // #2353: the shape check covers only this project's rows; a pane of another project cannot block this one.
      if (orca) { const found = orcaDoctorRow(await readOrcaProbe(orcaProbeRunner(orca), [cwd])); row(found.ok, found.name, found.detail); }
      // #1809 AC6: a pull kind written from a preset needs the hub's bridge registered in that CLI; the check reads that CLI's settings file and never writes it.
      for (const pull of pullRegistrationChecks(config.adapters, homedir())) row(pull.state === "present" ? true : pull.state === "missing" ? false : undefined, `${pull.kind} bridge registration`, pull.state === "present" ? "the hub's bridge is registered" : pull.state === "missing" ? `not registered in ${pull.preset}'s settings; run this yourself: ${pull.command}` : "the settings file could not be read");
      const omni = new OmniRoute(config.omniroute);
      const gateway = await omni.base();
      const status = omni.gatewayStatus(true);
      const configuredGateway = status.urls.length > 0;
      const keyPresent = omni.managed ? !!gateway : !!omni.apiKey();
      if (omni.managed) row(!!gateway, "dot serving", JSON.stringify(omni.managedStatus()));
      let inventoryFailure = omni.probeFailure()?.message;
      let inventory: string[] | undefined;
      if (gateway && routing && keyPresent) {
        try { inventory = await omni.models(); }
        catch (error) { inventoryFailure = error instanceof GatewayInventoryError ? error.message : "could not read the gateway model inventory"; }
      }
      const accessHint = gateway ? omni.accessTokenHint(gateway) : undefined;
      const gatewayDetail = inventoryFailure ?? (gateway ? `${new URL(gateway).host} healthy${accessHint ? `; ${accessHint}` : ""}`
        : configuredGateway ? "no candidate reachable (VPN off?); ahub local cannot run"
        : "not configured: see dot ai gateway use or set omniroute.urls in .agenthub/config.local.json (any OpenAI-compatible gateway); ahub local cannot run");
      row(configuredGateway ? !!gateway && !inventoryFailure : undefined, "omniroute", `${gatewayDetail}; source: ${status.source}`);
      if (status.warning) row(undefined, "machine gateway", status.warning);
      if (status.pinned) row(undefined, "machine gateway",
        `project pin overrides the machine gateway; remove it with ahub doctor --remove-gateway-pin ${shellQuote(cwd)}`);
      row(keyPresent, "omniroute key", keyPresent ? "present" : omni.managed ? "unconfirmed. Check the serving grant, adoption and gateway key file" : "missing: set OMNIROUTE_API_KEY or omniroute.api_key_file in .agenthub/config.local.json");
      if (!routing) {
        row(undefined, "routing models", "routing could not be read");
      } else if (inventory) {
        const routeAliases = Object.values(routing.hub_routes ?? {}).flatMap(route => [
          route.efficient ?? "fast", route.capable ?? "coding", ...(route.judge ? [route.judge] : []),
          ...(route.type === "decision" && route.decision_mode === "enforce" ? route.candidates?.map(candidate => candidate.alias) ?? [] : []),
        ]);
        const aliases = new Set([routing.local.fixed_model, ...Object.values(routing.classes).flatMap(policy => policy.fixed_model ? [policy.fixed_model] : []), ...routeAliases]);
        const served = new Set(inventory);
        const missing = [...aliases].filter(alias => !served.has(alias)).sort();
        for (const alias of missing) row(false, "routing model", `${alias} is not served by the gateway`);
        if (!missing.length) row(true, "routing models", `all ${aliases.size} routing aliases are served`);
      } else row(undefined, "routing models", inventoryFailure ?? accessHint ?? "gateway model inventory unavailable");
      const mlxConfig = config.mlx;
      if (mlxConfig.enabled === false) row(true, "pi mlx", "disabled (mlx.enabled=false; local endpoint not probed)");
      else {
        const mlx = await inspectMlx({ ...mlxConfig, runtimeDir: mlxConfig.runtimeDir ? resolve(cwd, mlxConfig.runtimeDir) : undefined, modelPath: mlxConfig.modelPath ? resolve(cwd, mlxConfig.modelPath) : undefined });
        row(mlx.state === "ready" || mlx.state === "stopped", "pi mlx", `${mlx.state}${mlx.model ? ` (${mlx.model})` : ""}${mlx.lastError ? `: ${mlx.lastError}` : ""}`);
      }

      const memoryLibraryReady = AGENT_MEM_REFUSAL === undefined;
      row(memoryLibraryReady, "memory library", memoryLibraryReady ? `amem ${AGENT_MEM_VERSION}; in-process, no claude-mem worker` : AGENT_MEM_REFUSAL!);
      // #1008: memory capture uses agent-mem's structured read-only preview. Legacy replacement previews can trigger a bounded read of the selected MCP file (#1996).
      // Preserve caller identity: agent-mem screens the plan for an agent, and doctor reports a refusal as unknown.
      for (const tool of DOCTOR_MEMORY_CAPTURE_PEERS) {
        const reading = readMemorySetup(tool);
        const preview = nativeMemoryReplacementPreview(tool, reading);
        const suiteShim = preview ? isSuiteMemoryMcp(tool, preview.file) : undefined;
        const found = nativeMemoryCaptureRow(tool, reading, suiteShim);
        row(found.ok, `memory capture: ${tool}`, found.detail);
      }
    } finally {
      // Preserve findings already collected if a later probe (for example config parsing) throws.
      if (options.json) console.log(JSON.stringify(checks, null, 2));
      else printOutput(renderDoctor(checks, options.columns, Date.now(), options.full, asciiMarkers(process.env, args.includes("--ascii"))), options.color);
      // CLI output standard v1: a check command exits 1 when any row is a failure (warnings and unknowns change nothing), `--json` included; the document is unchanged.
      // `ahub setup` prints the same report but keeps its own exit code (`doctorSetsExit` is cleared there).
      if (doctorSetsExit && checks.some(check => check.level === "fail")) process.exitCode = 1;
    }
  }
