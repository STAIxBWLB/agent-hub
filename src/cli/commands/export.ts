import { warnLine } from "../warn-line.ts";
import { join } from "node:path";
import { memoryProjectKey } from "@staix/agent-mem";
import { readEvents } from "../../hub/events.ts";
import { exportEvents, exportProjectId, ExportAccessError, ExportInputError, ExportRetryError } from "../../hub/events-export.ts";
import type { CommandContext } from "../command-context.ts";

const USAGE = "usage: ahub export [--since 7d|24h|<iso>] | ahub export --format jsonl --read-only [--cursor <nextCursor>] [--limit 1..10000]";

export async function run(context: CommandContext) {
    const { args, connect, cwd, identity, operationalIncomplete, since, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    if (args.includes("--read-only") || args.includes("--cursor") || args.includes("--limit") || args.includes("--format")) {
      // #1959: the versioned incremental export. Read-only by construction (no daemon, no lock, no write), so it is a person-side or collector command.
      if (identity.role === "tools") fail("ahub export --read-only is a person-side command; run it from a terminal or the collector, not as an agent");
      const valued = new Set(["--format", "--cursor", "--limit"]), flags = new Set(["--read-only", ...valued]);
      const given: Record<string, string> = {};
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (!flags.has(arg)) fail(`ahub export: unknown argument ${arg} (${USAGE})`);
        if (valued.has(arg)) { const value = args[i + 1]; if (value === undefined || value.startsWith("--") || arg in given) fail(`ahub export: ${arg} takes one value (${USAGE})`); given[arg] = value; i++; }
        else if (arg in given) fail(`ahub export: ${arg} given twice (${USAGE})`); else given[arg] = "";
      }
      if (given["--format"] !== "jsonl" || !("--read-only" in given)) fail(`ahub export: the incremental export needs --format jsonl --read-only (${USAGE})`);
      const limit = given["--limit"] === undefined ? undefined : /^[0-9]{1,6}$/.test(given["--limit"]) ? Number(given["--limit"]) : NaN;
      try {
        const result = exportEvents({ file: join(stateDir, "events.jsonl"), projectId: exportProjectId(memoryProjectKey(cwd)), ...(given["--cursor"] === undefined ? {} : { cursor: given["--cursor"] }), ...(limit === undefined ? {} : { limit }) });
        for (const exported of result.rows) console.log(JSON.stringify(exported));
        console.log(JSON.stringify(result.trailer));
      } catch (error) {
        if (error instanceof ExportRetryError) { warnLine(`ahub export: ${error.message}`); process.exit(75); }
        if (error instanceof ExportInputError || error instanceof ExportAccessError) fail(`ahub export: ${error.message}`);
        throw error;
      }
      return;
    }
    if(identity.role==="tools") {
      const hub=await connect();
      try {const result=await hub.request({t:"conductor_operational",op:"export",since:since()});if(result.ok!==true)fail(String(result.error??"operational export unavailable"),result.refusalAudited===true,result.authorityRefused);for(const row of result.events??[])console.log(JSON.stringify(row));operationalIncomplete(result,"event");}
      finally {hub.close();}
      return;
    }
    for (const e of readEvents(join(stateDir, "events.jsonl"), since())) console.log(JSON.stringify(e));
  }
