import { staleInstanceKey } from "../../hub/roster.ts";
import { shellQuote } from "../shell-quote.ts";
import { loadConfig } from "../../hub/config.ts";
import { rosterPreflight, rosterPreflightLines } from "../../adapters/definitions/native-cli-jcode-home-init.ts";
import { createInterface } from "node:readline/promises";
import { renderRoster } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect, cwd, outputArguments, outputOptions, peerDefinition, printOutput, projectCatalog, requireNamedPeerFeature } = context;
  const fail: CommandContext["fail"] = context.fail;
  const options = outputOptions(), flags = args.filter(arg => arg.startsWith("--")), positional = outputArguments().filter(arg => arg !== "--yes" && arg !== "--now");
  const [sub = "list", peer, ...extra] = positional;
  if (!["list", "add", "remove"].includes(sub) || extra.length || (sub === "list" ? peer !== undefined : !peerDefinition(peer) && !(sub === "remove" && typeof peer === "string" && staleInstanceKey(peer, projectCatalog))) || flags.some(flag => !["--json", "--full", "--yes", "--now"].includes(flag) && !flag.startsWith("--color=")) || (sub !== "list" && options.json) || (sub === "list" && flags.some(flag => ["--yes", "--now"].includes(flag))) || (sub === "add" && flags.includes("--now"))) fail("usage: ahub roster [--json] | add <peer> [--yes] | remove <peer> [--yes] [--now]");
  const hub = await connect();
  try {
    requireNamedPeerFeature(hub, peer);
    const request = async (message: Record<string, unknown>) => { const reply = await hub.request(message, 35_000); if (reply.ok !== true) fail(String(reply.error ?? "roster request refused"),reply.refusalAudited===true,reply.authorityRefused); return reply; };
    if (sub === "list") {
      const view = await request({ t: "settings_get" });
      if (!Array.isArray(view.roster)) fail("upgrade the running hub to use ahub roster");
      return options.json ? console.log(JSON.stringify(view.roster, null, 2)) : printOutput(renderRoster(view.roster, options.columns), options.color);
    }
    // A key whose instance is no longer declared is deleted (null), never set to false: there is no peer left for it to switch off (#225).
    const key = `roster.${peer}`, stale = sub === "remove" && !peerDefinition(peer) && staleInstanceKey(peer!, projectCatalog), value = stale ? null : sub === "add";
    const preview = await request({ t: "settings_preview", key, value });
    printOutput((preview.lines ?? []).map((text: string) => [{ text }]), options.color);
    // #1627 B: adding a peer shows what it would start with, and asks first. Without a terminal and without --yes nothing is changed; a conductor that passes --yes keeps today's authority.
    if (sub === "add") {
      const config = loadConfig(cwd), kind = peerDefinition(peer)?.kind ?? peer!;
      printOutput(rosterPreflightLines(peer!, rosterPreflight(peer!, kind, cwd, config, process.env)).map(text => [{ text }]), options.color);
      if (!flags.includes("--yes")) {
        if (!process.stdin.isTTY) fail(`not a terminal: nothing was changed; rerun with: cd ${shellQuote(cwd)} && ahub roster add ${peer} --yes`);
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        let answer: string; try { answer = await rl.question(`Add ${peer} to the roster? [y/N] `); } finally { rl.close(); }
        if (!/^(y|yes)$/i.test(answer.trim())) return console.log("nothing was changed");
      }
    }
    if (sub === "remove" && !flags.includes("--yes")) {
      if (!process.stdin.isTTY) fail("not a terminal: nothing was changed; rerun with --yes after reviewing the preview");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      let answer: string; try { answer = await rl.question(`Remove ${peer}? [y/N] `); } finally { rl.close(); }
      if (!/^(y|yes)$/i.test(answer.trim())) return console.log("nothing was changed");
    }
    const result = await request({ t: "settings_set", key, value, ...(sub === "remove" ? { confirm: peer, now: flags.includes("--now") } : {}) });
    printOutput([[{ text: result.text }]], options.color);
  } finally { hub.close(); }
}
