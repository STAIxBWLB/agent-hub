import { join } from "node:path";
import { readPersonSteps } from "../../hub/person-steps-read.ts";
import { readEvents } from "../../hub/events.ts";
import { summarize, summarizeByTask } from "../../hub/report.ts";
import { readDogfood } from "../../hub/dogfood-read.ts";
import { dogfoodSince, formatDogfood } from "../../hub/dogfood.ts";
import { asciiMarkers } from "../console-state.ts";
import { renderReport } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, cwd, outputOptions, printOutput, since, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    const options = outputOptions();
    if (args.includes("--dogfood")) {
      let from: number;
      try { from = dogfoodSince(args.filter(arg => !arg.startsWith("--color="))); }
      catch { return fail("usage: ahub report --dogfood [--since 7d|<iso>] [--json]"); }
      const scorecard = await readDogfood(cwd, stateDir, from);
      return console.log(options.json ? JSON.stringify(scorecard, null, 2) : formatDogfood(scorecard).join("\n"));
    }
    const by = args.indexOf("--by");
    if (by >= 0 && args[by + 1] !== "task") return fail("--by takes task");
    const from = since();
    const steps = args.includes("--person-steps") ? readPersonSteps(stateDir, from, Date.now()) : undefined;
    const events = steps ? steps.events ?? [] : readEvents(join(stateDir, "events.jsonl"), from);
    const data = by >= 0 ? summarizeByTask(events, steps) : summarize(events, steps);
    if (options.json) return console.log(JSON.stringify(data, null, 2));
    printOutput(renderReport(data, options.columns, Date.now(), by >= 0, asciiMarkers(process.env, args.includes("--ascii"))), options.color);
  }
