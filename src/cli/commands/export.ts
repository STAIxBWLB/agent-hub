import { join } from "node:path";
import { readEvents } from "../../hub/events.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { connect, identity, operationalIncomplete, since, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    if(identity.role==="tools") {
      const hub=await connect();
      try {const result=await hub.request({t:"conductor_operational",op:"export",since:since()});if(result.ok!==true)fail(String(result.error??"operational export unavailable"),result.refusalAudited===true,result.authorityRefused);for(const row of result.events??[])console.log(JSON.stringify(row));operationalIncomplete(result,"event");}
      finally {hub.close();}
      return;
    }
    for (const e of readEvents(join(stateDir, "events.jsonl"), since())) console.log(JSON.stringify(e));
  }

const READ_ONLY_FORM = "ahub export --format jsonl --read-only [--cursor C] [--limit N]";

/** Enter before the legacy project selector or caller audit can open state. */
export async function runReadOnly(args: readonly string[], options: { project?: string; liveTest: boolean; person: boolean; cwd: string }): Promise<number> {
  const refuse = (reason: string): number => { console.error(reason + "; use " + READ_ONLY_FORM); return 1; };
  if (options.project !== undefined || args.some(a => a === "--project" || a.startsWith("--project="))) return refuse("--read-only export uses the current project and refuses --project");
  if (args.some(a => a === "--since" || a.startsWith("--since="))) return refuse("--read-only export uses a cursor and refuses --since");
  if (!options.person || options.liveTest || args.includes("--live-test")) return refuse("--read-only export is person-only and refuses tools-role delegation and --live-test");

  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (flags.has(key)) return refuse("duplicate export flag");
    if (key === "--read-only") { flags.set(key, ""); continue; }
    if (key !== "--format" && key !== "--cursor" && key !== "--limit") return refuse("unsupported read-only export flag");
    const value = args[++i];
    if (!value || value.startsWith("--")) return refuse("missing export flag value");
    flags.set(key, value);
  }
  if (!flags.has("--read-only") || flags.get("--format") !== "jsonl") return refuse("cursor export requires --format jsonl and --read-only");
  const limitText = flags.get("--limit") ?? "1000", limit = Number(limitText);
  if (!/^[1-9][0-9]*$/.test(limitText) || !Number.isSafeInteger(limit) || limit > 10_000) return refuse("--limit must be an integer from 1 to 10000");
  const { exportEvents } = await import("../../hub/events-export.ts");
  const { readOnlyExportProject } = await import("../events-export-project.ts");
  let project: ReturnType<typeof readOnlyExportProject>;
  try { project = readOnlyExportProject(options.cwd); }
  catch { return refuse("project or Git config is unreadable; check the current checkout and its local Git config"); }
  let page: ReturnType<typeof exportEvents>;
  try {
    const cursor = flags.get("--cursor");
    page = exportEvents(project.file, { projectId: project.projectId, ...(cursor !== undefined ? { cursor } : {}), limit });
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "cannot read event export");
  }
  const lines = page.rows.map(row => JSON.stringify(row));
  lines.push(JSON.stringify(page.trailer));
  await Bun.write(Bun.stdout, lines.join("\n") + "\n");
  if (page.diagnostic) console.error(page.diagnostic);
  return page.exit;
}
