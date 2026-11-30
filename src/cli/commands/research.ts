import { refuseUnsupportedExportFormat } from "./shared-refusals.ts";
import { join } from "node:path";
import { Registry, type Project } from "../../hub/registry.ts";
import { datasetInputFor, exportResearchDataset, projectFamilyOf } from "../../hub/research-dataset.ts";
import { readEvidence } from "../../hub/research-record.ts";
import { VERSION } from "../../version.ts";
import { readEvents } from "../../hub/events.ts";
import { addonReport, appendRecords, closedAtOf, formatAddons, formatResearch, readStores, researchReport, taskRecords, toCsv } from "../../hub/research.ts";
import type { CommandContext } from "../command-context.ts";

export function run(context: CommandContext) {
    const { args, cwd, researchArgs, researchProject, since, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    // #247: measures from the opt-in research records; `export` writes them out, `backfill` builds them from events.jsonl.
    const [sub] = args;
    researchArgs();
    if (sub === "backfill") {
      const project = researchProject(), familyOf = projectFamilyOf(cwd);
      const written = appendRecords(project.id, taskRecords(readEvents(join(stateDir, "events.jsonl")), project.id, { version: VERSION, source: "backfill" }, { ...readEvidence(stateDir, project.id), ...(familyOf ? { familyOf } : {}) }));
      return console.log(`${written} research record${written === 1 ? "" : "s"} written from this project's events`);
    }
    const all = args.includes("--all");
    const from = since();
    if (sub === "export" && args.includes("--dataset")) {
      // #1277: the dataset is read-only over the stores; a project that was never researched has no file and no directory. The target is refused inside any registered project.
      const registry = new Registry();
      let registered: Project[];
      try { registered = registry.list(); } finally { registry.close(); }
      const here = researchProject(false), chosen = all ? registered : [here];
      const inputs = chosen.flatMap(p => { const input = datasetInputFor(p); return input ? [input] : []; });
      if (!inputs.length) return fail(all ? "no registered project has research records" : "this project has no research records; turn research on and run ahub research backfill");
      try {
        const written = exportResearchDataset(args[args.indexOf("--dataset") + 1]!, inputs, { ...(from > 0 ? { since: from } : {}) }, [...registered, here]);
        for (const w of written) console.log(`${w.projectKeyHash}: ${w.counts.tasks} task${w.counts.tasks === 1 ? "" : "s"} (${w.counts.approved} approved, ${w.counts.cancelled} cancelled), ${w.counts.labels} label${w.counts.labels === 1 ? "" : "s"} -> ${w.dir}`);
      } catch (error) { return fail((error as Error).message); }
      return;
    }
    const records = readStores(all ? undefined : researchProject(false).id);
    if (sub === "export") {
      const format = args[args.indexOf("--format") + 1] ?? "jsonl";
      if (args.includes("--format") && !["jsonl", "csv"].includes(format)) refuseUnsupportedExportFormat(fail);
      const kept = records.filter((r) => r.kind === "label" || Date.parse(closedAtOf(r) ?? "") >= from);
      return void process.stdout.write(args.includes("--format") && format === "csv" ? toCsv(kept) : kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : ""));
    }
    if (sub === "addons") {
      // #248: approved tasks with each add-on on against off, by the tooling fingerprint in their records.
      const rows = addonReport(records, from);
      return console.log(args.includes("--json") ? JSON.stringify(rows, null, 2) : formatAddons(rows).join("\n"));
    }
    if (sub !== undefined && !sub.startsWith("--")) fail("usage: ahub research [--since 30d] [--all] [--json] | addons [--since] [--all] [--json] | export [--format jsonl|csv | --dataset <dir>] [--since] [--all] | backfill");
    const r = researchReport(records, from);
    console.log(args.includes("--json") ? JSON.stringify(r, null, 2) : formatResearch(r).join("\n"));
  }
