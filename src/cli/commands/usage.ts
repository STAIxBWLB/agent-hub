import { refuseMissingFlagValue } from "./shared-refusals.ts";
import { USAGE_GROUPS, LIMITS_MAX } from "../../hub/usage-rollup.ts";
import { renderUsage, renderLimits, renderTotal } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect, outputArguments, outputOptions, printOutput, since } = context;
    const fail: CommandContext["fail"] = context.fail;
    const options = outputOptions();
    const rest = outputArguments();
    const sub = rest[0] !== undefined && !rest[0].startsWith("--") ? rest[0] : undefined;
    if (sub !== undefined && !["limits", "total"].includes(sub)) fail("usage: ahub usage [--since 7d|<iso>] [--by peer|task|issue|pr|release|day|model] [--json] | limits [--peer <id>] [--limit <n>] [--json] | total [--json]");
    const flags = sub === undefined ? rest : rest.slice(1);
    const valueFlags = sub === "limits" ? ["--peer", "--limit"] : sub === undefined ? ["--since", "--by"] : [];
    for (let i = 0; i < flags.length; i++) {
      if (!valueFlags.includes(flags[i]!)) fail(`unknown argument ${JSON.stringify(flags[i]!.slice(0, 40))}; run ahub help`);
      if (flags[++i] === undefined || flags[i]!.startsWith("--")) refuseMissingFlagValue(fail, flags[i - 1]);
    }
    const value = (flag: string) => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] : undefined; };
    const by = value("--by"), peer = value("--peer"), limitText = value("--limit");
    const limit = limitText === undefined ? undefined : /^\d+$/.test(limitText) ? Number(limitText) : NaN;
    if (limit !== undefined && !(limit >= 1 && limit <= LIMITS_MAX)) fail(`--limit takes a whole number from 1 to ${LIMITS_MAX}`);
    if (by !== undefined && !(USAGE_GROUPS as readonly string[]).includes(by)) fail(`--by takes ${USAGE_GROUPS.join(", ")}`);
    const from = since();
    const hub = await connect();
    const reply = await hub.request(sub === "limits" ? { t: "usage", op: "limits", ...(peer ? { peer } : {}), ...(limit !== undefined ? { limit } : {}) } : sub === "total" ? { t: "usage", op: "total" }
      : { t: "usage", op: "query", by: by ?? "peer", ...(from ? { since: from } : {}) }, 35_000);
    hub.close();
    if (!reply.ok) return fail(String(reply.error ?? "usage refused"));
    if (reply.behind) process.stderr.write("ahub: the usage roll-up is still catching up with the event log: these numbers are partial; run it again in a few seconds\n");
    if (options.json) return console.log(JSON.stringify(sub === "limits" ? { limits: reply.limits, current: reply.current } : sub === "total" ? reply.total : reply.usage, null, 2));
    printOutput(sub === "limits" ? renderLimits(reply.limits, reply.current, options.columns) : sub === "total" ? renderTotal(reply.total, options.columns) : renderUsage(reply.usage, options.columns), options.color);
  }
