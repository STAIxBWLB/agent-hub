import { readFileSync } from "node:fs";
import { renderBudgetResult } from "../upgrade-output.ts";
import { renderBudget, renderExecutionBudgetStatus } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect, outputArguments, outputOptions, printOutput, takeFlags } = context;
  const fail: CommandContext["fail"] = context.fail;
  const options = outputOptions();
  const hub = await connect();
  if (outputArguments()[0] === "execution") {
    const op = outputArguments()[1] ?? "status";
    let request: Record<string, unknown> = { t: "execution_budget", op, ...(outputArguments()[2] ? { id: outputArguments()[2] } : {}) };
    if (op === "configure") {
      // #1513 AC3: the reason is optional; without one the budget is configured exactly as before.
      const flags = takeFlags(outputArguments().slice(2), ["--reason"], []);
      const configPath = flags.rest[0];
      if (!configPath || flags.rest.length > 1) { hub.close(); fail("usage: ahub budget execution configure <config.json> [--reason <text>]"); }
      try { request = { t: "execution_budget", op, config: JSON.parse(readFileSync(configPath, "utf8")), ...(flags.one["--reason"] ? { reason: flags.one["--reason"] } : {}) }; }
      catch { hub.close(); fail("cannot read execution budget JSON configuration"); }
    }
    const result = await hub.request(request); hub.close();
    if (!result.ok) fail(result.error);
    const data = result.budgets ?? result.budget ?? { disabled: result.disabled };
    if (options.json) return console.log(JSON.stringify(data, null, 2));
    if (op === "configure" || op === "disable") return printOutput(renderBudgetResult(op, op === "configure" ? result.budget : result, options.columns, Date.now()), options.color);
    return printOutput(renderExecutionBudgetStatus(result.budgets, options.columns, Date.now()), options.color);
  }
  let set: Record<string, unknown> | undefined;
  if (args[0] === "resume") {
    if (!args[1]) fail("usage: ahub budget resume <peer>");
    const res = await hub.request({ t: "budget", resume: args[1] });
    hub.close();
    if (!res.ok) fail(res.error);
    return console.log(`${args[1]} resumed; the coordinator leaves it alone until its window resets`);
  }
  if (args[0] === "set") {
    const flags = takeFlags(args.slice(1), ["--resets-in", "--window"], []);
    const [peer, used] = flags.rest;
    if (!peer || used === undefined) fail("usage: ahub budget set <peer> <0..1> [--resets-in 30m] [--window 5h|week]");
    const m = /^(\d+)(s|m|h)$/.exec(flags.one["--resets-in"] ?? "");
    if (flags.one["--resets-in"] && !m) fail("--resets-in takes a duration like 90s, 30m or 5h");
    set = { peer, used: Number(used), window: flags.one["--window"], ...(m ? { resetsInMs: Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"] } : {}) };
  }
  const res = await hub.request({ t: "budget", ...(set ? { set } : {}) });
  hub.close();
  if (!res.ok) fail(res.error);
  const data = { budget: res.budget, ...(res.peers ? { peers: res.peers } : {}), ...(res.review ? { review: res.review } : {}), gate: res.gate };
  if (options.json) return console.log(JSON.stringify(data, null, 2));
  printOutput(renderBudget(data, options.columns, Date.now(), options.full), options.color);
}
