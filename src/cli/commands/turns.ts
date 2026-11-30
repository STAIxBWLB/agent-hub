import { renderTurns } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export function run({ outputArguments, outputOptions, printOutput, takeFlags, turnRecords }: CommandContext) {
    const options = outputOptions();
    const { one, rest } = takeFlags(outputArguments(), ["--limit"], []);
    const turns = turnRecords(t => t.list(rest[0], Number(one["--limit"]) || 20), []);
    if (options.json) return console.log(JSON.stringify(turns, null, 2));
    printOutput(renderTurns(turns, options.columns, Date.now()), options.color);
  }
