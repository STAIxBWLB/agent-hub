import { loadConfig } from "../../hub/config.ts";
import { createInterface } from "node:readline/promises";
import { runSpecs, runSpecsStamp, runSpecsStampPlan, type SpecsStampTerminal } from "../specs.ts";
import type { CommandContext } from "../command-context.ts";

export async function run({ args, cwd, connect, fail }: CommandContext) {
    const io = {
      out: (line: string) => console.log(line),
      error: (line: string) => {
        if (line.startsWith("usage:")) fail(`usage: ${line.slice("usage: ".length)}. See ahub help specs`);
        console.error(line);
      },
    };
    if (args[0] === "stamp-plan") { process.exitCode = runSpecsStampPlan(args.slice(1), cwd, loadConfig(cwd).specs, io); return; }
    if (args[0] !== "stamp") { process.exitCode = runSpecs(args, cwd, loadConfig(cwd).specs); return; }
    // #1064 T3: person only. An agent identity never gets here (stamp is a `console` command in classifyPeerCommand); runSpecsStamp also refuses a run with no terminal.
    // #2253: `stamp --apply <digest>` is the one other way in: the instructed exact form runs it as a daemon child over inherited IPC, and the hub authorizes it only for the configured conductor.
    const apply = args.includes("--apply");
    const inherited = typeof process.send === "function";
    const rl = !apply && process.stdin.isTTY && process.stdout.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
    // The inherited IPC channel is claimable once, so one client serves the grant and the recheck right before the write, and closes after the run.
    let hub: Awaited<ReturnType<CommandContext["connect"]>> | undefined;
    const authorize: SpecsStampTerminal["authorize"] = apply && process.env.AGENTHUB_INSTRUCTED_IPC === "1" ? async grant => {
      hub ??= await connect();
      const reply = await hub.request({ t: "specs", op: "authorize", ...grant }, 30_000);
      if (!reply.ok || typeof reply.peer !== "string" || typeof reply.receipt !== "string")
        return { ok: false, error: String(reply.error ?? "the hub did not authorize the stamp") };
      if (inherited && (grant.recheck || !grant.documents) && reply.committed !== true)
        return { ok: false, error: "the hub did not confirm the stamp. Check the working tree before retrying" };
      return { ok: true, peer: reply.peer, receipt: reply.receipt, ...(reply.committed === true && { committed: true as const }) };
    } : undefined;
    try {
      process.exitCode = await runSpecsStamp(args.slice(1), cwd, loadConfig(cwd).specs, { isTTY: !!rl, ask: async question => !!rl && /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()), ...(authorize ? { authorize } : {}) }, io);
    } finally { rl?.close(); hub?.close(); }
  }
