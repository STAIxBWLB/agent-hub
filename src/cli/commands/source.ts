import { matchesPolicy } from "../../hub/path-policy.ts";
import { TextProjections, type ProjectedText } from "../../hub/text-projection.ts";
import { fetchSourceUrl, MAX_SOURCE_BYTES, screenRegistration, sourceProjectionReceipt, SourceRegistry } from "../../hub/sources.ts";
import { renderSourceAdd, renderSourceList } from "../source-output.ts";
import { currentRouting } from "../../hub/routing.ts";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { realPath } from "../../hub/project.ts";
import { asciiMarkers } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { SOURCE_USAGE, args, cwd, outputOptions, printOutput, projectConfig, stateDir, warn } = context;
  const fail: CommandContext["fail"] = context.fail;
  // #508: the source registry. `add` is the person's or the configured conductor's (#933: admitted and audited by the daemon before this runs) and local:
  // it reads and writes the hub state dir directly and needs no daemon. A URL is fetched here, once, by this process; no hub tool or agent ever fetches one.
  const options = outputOptions();
  const operands = args.filter(arg => arg !== "--json" && arg !== "--full" && !arg.startsWith("--color="));
  const [sub, ...rest] = operands;
  const registry = new SourceRegistry(stateDir);
  if (sub === "list" && rest.length === 0) {
    const rows = registry.list();
    if (options.json) return console.log(JSON.stringify(rows, null, 2));
    return printOutput(renderSourceList(rows, options.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), options.color);
  }
  if (sub !== "add" || rest.length !== 1 || !rest[0]) return fail(SOURCE_USAGE);
  const target = rest[0], config = projectConfig();
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(target);
  let bytes: Buffer, origin: string, kind: "file" | "url", absolute: string | undefined;
  try {
    if (isUrl) {
      const fetched = await fetchSourceUrl(target);
      bytes = fetched.bytes; origin = fetched.finalUrl; kind = "url";
    } else {
      absolute = realPath(resolve(cwd, target));
      const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) throw new Error("not a regular file");
        if (st.size > MAX_SOURCE_BYTES) throw new Error(`file is ${st.size} bytes, over the ${MAX_SOURCE_BYTES} byte cap (MAX_PROJECTION_INPUT); nothing was stored`);
        bytes = Buffer.alloc(st.size); let got = 0;
        while (got < bytes.length) { const n = readSync(fd, bytes, got, bytes.length - got, got); if (!n) break; got += n; }
        if (got !== st.size) throw new Error("the file changed while it was read");
      } finally { closeSync(fd); }
      origin = absolute; kind = "file";
    }
  } catch (error) { return fail(`cannot register ${isUrl ? "that URL" : target}: ${(error as Error).message}`); }
  const projections = new TextProjections({ cwd, stateDir, config: config.text_projection ?? {}, deny: config.local.deny, readAllow: config.local.read_allow, log: line => warn(line) });
  const extension = /\.[A-Za-z0-9]{1,16}$/.exec(isUrl ? new URL(origin).pathname : origin)?.[0] ?? "";
  let converted: ProjectedText | undefined;
  const verdict = screenRegistration({ bytes, kind, ...(absolute ? { path: absolute, typedPath: resolve(cwd, target) } : {}) }, {
    piiPaths: config.pii?.paths ?? [], piiPatterns: currentRouting(cwd).signals.pii_patterns, cwd, matchesPolicy,
    project: data => { converted = extension ? projections.projectBytes(join(cwd, `source${extension.toLowerCase()}`), data) : undefined; return converted?.text; },
  });
  const projection = sourceProjectionReceipt(bytes, verdict.text, converted ? { extension: extension.toLowerCase(), value: converted } : undefined);
  let added;
  try { added = registry.add({ bytes, kind, origin, private: verdict.private, ...(verdict.text !== undefined ? { text: verdict.text } : {}), ...(projection ? { projection } : {}) }); }
  catch (error) { return fail(`cannot register ${isUrl ? "that URL" : target}: ${(error as Error).message}`); }
  const meta = registry.get(added.id);
  if (!meta) return fail(`the record for ${added.id} cannot be read after it was registered; inspect ${join(stateDir, "sources")}`);
  const result = { id: added.id, created: added.created, upgraded: added.upgraded, kind: meta.kind, origin: meta.origin, sha256: meta.sha256, bytes: meta.bytes, private: meta.private, text: added.text, reasons: verdict.reasons };
  if (options.json) return console.log(JSON.stringify(result, null, 2));
  printOutput(renderSourceAdd(result, options.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), options.color);
}
