import { loadConfig } from "../../hub/config.ts";
import { createInterface } from "node:readline/promises";
import { runSpecs, runSpecsStamp } from "../specs.ts";
import type { CommandContext } from "../command-context.ts";

export async function run({ args, cwd }: CommandContext) {
    if (args[0] !== "stamp") { process.exitCode = runSpecs(args, cwd, loadConfig(cwd).specs); return; }
    // #1064 T3: person only. An agent identity never gets here (stamp is a `console` command in classifyPeerCommand); runSpecsStamp also refuses a run with no terminal.
    const rl = process.stdin.isTTY && process.stdout.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
    try {
      process.exitCode = await runSpecsStamp(args.slice(1), cwd, loadConfig(cwd).specs, { isTTY: !!rl, ask: async question => /^y(es)?$/i.test((await rl!.question(`${question} [y/N] `)).trim()) });
    } finally { rl?.close(); }
  }
