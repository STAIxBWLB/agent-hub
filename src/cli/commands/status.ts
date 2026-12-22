import { petView, renderPet } from "../pet.ts";
import { loadPetConfig } from "../pet-config.ts";
import { join } from "node:path";
import { hubHome } from "../../hub/project.ts";
import { goalCommand } from "../memory.ts";
import { memoryIndexExists } from "../../hub/memory-profile.ts";
import { asciiMarkers } from "../console-state.ts";
import { daemonRestart, globalCliVersion } from "../console-versions.ts";
import { renderStatus, renderStatusDefault } from "../output.ts";
import { launcherOf } from "../terminal-recovery.ts";
import { definitionOf } from "../../adapters/registry.ts";
import { readInstanceConfig } from "../../hub/instance-config.ts";
import type { CommandContext } from "../command-context.ts";

let bound: ReturnType<typeof readInstanceConfig> | undefined;

/**
 * #2272: attach each live peer's recovery readiness, read from the adapter the planner resolves for it (a declared instance such as
 * jcode-local included). An offline row projects nothing: the planner skips offline peers, so the warning clears once the prescribed stop has run.
 */
export function projectRecoveryReadiness(peers: Record<string, unknown>, adapterOf: (peer: string) => { session: { readiness?: (peer: never) => unknown } } | undefined): void {
  for (const [peer, row] of Object.entries(peers)) {
    if (!row || typeof row !== "object") continue;
    const state = (row as { state?: unknown }).state;
    if (typeof state !== "string" || state === "offline") continue;
    const readiness = adapterOf(peer)?.session.readiness?.({ id: peer, state } as never);
    if (readiness) Object.assign(row as object, { recoveryReadiness: readiness });
  }
}

export async function run({ args, caller, connect, cwd, stateDir, outputOptions, printOutput, printProjects }: CommandContext) {
    const options = outputOptions();
    if (args.includes("--all")) return printProjects(options);
    const hub = await connect();
    try {
      const companion = options.json && caller.role === "console";
      const { status } = await hub.request({ t: "status", specs: true, ...(companion ? { companion: true } : {}) });
      // #2272: the recovery plan as the adapter's own policy reads it, projected for display. Read-only: it asks the hub nothing more
      // and carries no session id, path or work, so a connected, trusted Jcode shows blocked recovery and never a positive claim.
      projectRecoveryReadiness(status.peers ?? {}, peer => {
        const builtin = definitionOf(peer);
        if (builtin) return builtin;
        try { bound ??= readInstanceConfig(cwd); return bound.catalog.definitionOf(peer, bound.instances); } catch { return undefined; }
      });
      if (options.json) {
        if (companion && typeof status.instanceId === "string") {
          await Promise.all(Object.entries(status.peers ?? {}).map(async ([peer, row]) => {
            if (!row || typeof row !== "object" || !("state" in row) || row.state === "offline") return;
            const launch = await launcherOf(peer, cwd, { stateDir, instanceId: status.instanceId }).catch(() => undefined);
            if (launch?.state === "live" && launch.record?.paneKey) Object.assign(row, { orcaPaneKey: launch.record.paneKey });
          }));
        }
        return console.log(JSON.stringify(status, null, 2));
      }
      const quota = await hub.request({ t: "budget" });
      // CLI output standard v1: the default view answers "is it OK, and what do I do next"; every detail the older view printed stays behind --verbose (and --full, which adds the long ids).
      const data = { ...status, budget: quota.budget ?? {}, daemonRestart: daemonRestart(status.version, globalCliVersion(), cwd) };
      printOutput(options.verbose || options.full ? renderStatus(data, options.columns, Date.now(), options.full, asciiMarkers(process.env, args.includes("--ascii"))) : renderStatusDefault(data, options.columns, Date.now(), asciiMarkers(process.env, args.includes("--ascii"))), options.color);
      if (status.needs) { const pet = loadPetConfig(cwd); if (pet.enabled) console.log(renderPet(petView(status), false, pet.character)); }
      // #258: open long-term tasks and who holds them, as of this machine's last memory sync.
      if (status.memoryProfile ? status.memoryProfile.state === "ready" : memoryIndexExists(join(hubHome(), "memory"))) {
        try { const lines = await goalCommand(["list"], cwd); if (!lines.startsWith("no open")) console.log(`\nlong-term tasks\n${lines}`); } catch { /* memory unreadable: status goes on */ }
      }
    } finally { hub.close(); }
  }
