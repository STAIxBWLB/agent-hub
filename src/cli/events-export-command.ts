const READ_ONLY_FORM = "ahub export --format jsonl --read-only [--cursor C] [--limit N]";

/** Enter before the legacy project selector or caller audit can open state. */
export async function runReadOnly(args: readonly string[], options: { project?: string; liveTest: boolean; person: boolean; cwd: string }): Promise<number> {
  const refuse = async (reason: string, code: 1 | 2 = 1): Promise<number> => {
    await Bun.write(Bun.stderr, (code === 2 ? "usage: " : "") + reason + "; use " + READ_ONLY_FORM + "\n");
    return code;
  };
  if (options.project !== undefined || args.some(a => a === "--project" || a.startsWith("--project="))) return refuse("--read-only export uses the current project and refuses --project");
  if (args.some(a => a === "--since" || a.startsWith("--since="))) return refuse("--read-only export uses a cursor and refuses --since");
  if (!options.person || options.liveTest || args.includes("--live-test")) return refuse("--read-only export is person-only and refuses tools-role delegation and --live-test");

  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (flags.has(key)) return refuse("duplicate export flag", 2);
    if (key === "--read-only") { flags.set(key, ""); continue; }
    if (key !== "--format" && key !== "--cursor" && key !== "--limit") return refuse("unsupported read-only export flag", 2);
    const value = args[++i];
    if (!value || value.startsWith("--")) return refuse("missing export flag value", 2);
    flags.set(key, value);
  }
  if (!flags.has("--read-only") || flags.get("--format") !== "jsonl") return refuse("cursor export requires --format jsonl and --read-only", 2);
  const limitText = flags.get("--limit") ?? "1000", limit = Number(limitText);
  if (!/^[1-9][0-9]*$/.test(limitText) || !Number.isSafeInteger(limit) || limit > 10_000) return refuse("--limit must be an integer from 1 to 10000", 2);
  const { exportEvents, InvalidEventCursor } = await import("../hub/events-export.ts");
  const { readOnlyExportProject } = await import("./events-export-project.ts");
  const { STATE_BASE, STATE_TREE } = await import("../hub/project.ts");
  let project: ReturnType<typeof readOnlyExportProject>;
  try { project = readOnlyExportProject(options.cwd); }
  catch (error) {
    const message = error instanceof Error ? error.message : "";
    // #2313: a malformed declaration names its own variable; only an unreadable checkout gets the checkout diagnostic.
    if (message.startsWith(`${STATE_TREE} `) || message.startsWith(`${STATE_BASE} `)) { await Bun.write(Bun.stderr, `ahub: ${message}\n`); return 1; }
    return refuse("project or Git config is unreadable; check the current checkout and its local Git config");
  }
  let page: ReturnType<typeof exportEvents>;
  try {
    const cursor = flags.get("--cursor");
    page = exportEvents(project.file, { projectId: project.projectId, ...(cursor !== undefined ? { cursor } : {}), limit });
  } catch (error) {
    return refuse(error instanceof Error ? error.message : "cannot read event export", error instanceof InvalidEventCursor ? 2 : 1);
  }
  const lines = page.rows.map(row => JSON.stringify(row));
  lines.push(JSON.stringify(page.trailer));
  await Bun.write(Bun.stdout, lines.join("\n") + "\n");
  if (page.diagnostic) await Bun.write(Bun.stderr, page.diagnostic + "\n");
  return page.exit;
}
