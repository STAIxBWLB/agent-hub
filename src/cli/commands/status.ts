import { petView, renderPet } from "../pet.ts";
import { loadPetConfig } from "../pet-config.ts";
import { join } from "node:path";
import { hubHome } from "../../hub/project.ts";
import { goalCommand } from "../memory.ts";
import { memoryIndexExists } from "../../hub/memory-profile.ts";
import { asciiMarkers } from "../console-state.ts";
import { renderStatus, renderStatusDefault } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run({ args, connect, cwd, outputOptions, printOutput, printProjects }: CommandContext) {
    const options = outputOptions();
    if (args.includes("--all")) return printProjects(options);
    const hub = await connect();
    try {
      const { status } = await hub.request({ t: "status", specs: true });
      if (options.json) return console.log(JSON.stringify(status, null, 2));
      const quota = await hub.request({ t: "budget" });
      // CLI output standard v1: the default view answers "is it OK, and what do I do next"; every detail the older view printed stays behind --verbose (and --full, which adds the long ids).
      const data = { ...status, budget: quota.budget ?? {} };
      printOutput(options.verbose || options.full ? renderStatus(data, options.columns, Date.now(), options.full, asciiMarkers(process.env, args.includes("--ascii"))) : renderStatusDefault(data, options.columns, Date.now(), asciiMarkers(process.env, args.includes("--ascii"))), options.color);
      if (status.needs) { const pet = loadPetConfig(cwd); if (pet.enabled) console.log(renderPet(petView(status), false, pet.character)); }
      // #258: open long-term tasks and who holds them, as of this machine's last memory sync.
      if (status.memoryProfile ? status.memoryProfile.state === "ready" : memoryIndexExists(join(hubHome(), "memory"))) {
        try { const lines = await goalCommand(["list"], cwd); if (!lines.startsWith("no open")) console.log(`\nlong-term tasks\n${lines}`); } catch { /* memory unreadable: status goes on */ }
      }
    } finally { hub.close(); }
  }
