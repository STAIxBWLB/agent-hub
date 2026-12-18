import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { piInstallReceiptLines, runAgents, type PiInstallContext } from "../agents.ts";
import { MAX_COMPAT_TABLE_BYTES, parsePublishedTable } from "../agents-latest-table.ts";
import { shellQuote } from "../shell-quote.ts";
import { configTracked } from "../../hub/config-trust.ts";
import { readInstanceConfigLayers } from "../../hub/instance-config.ts";
import { renderLifecycleReceipt } from "../reset-output.ts";
import { runAgentsLatest } from "../agents-latest.ts";
import { runAgentsAdd, runAgentsPresets } from "../agents-presets.ts";
import { COMPAT, configuredCommands, newestVerifiedPiVersion } from "../../adapters/compat.ts";
import { loadConfig } from "../../hub/config.ts";
import type { CommandContext } from "../command-context.ts";
import { recordPersonOpAudit } from "../identity-audit.ts";

export function run(context: CommandContext) {
    const { args, cwd } = context;
    const fail: CommandContext["fail"] = context.fail;
  // #1809 T1: both forms are person-only through src/cli/identity.ts (any `agents` argument but --json); neither loads the project config.
  if (args[0] === "presets") return runAgentsPresets(args.slice(1), fail);
  if (args[0] === "add") return runAgentsAdd(args.slice(1), cwd, fail);
  if (args[0] === "install") return installPi(args.slice(1), context);
  const commands = configuredCommands(loadConfig(cwd));
  // #1808 T5: the one network read, person-run (src/cli/identity.ts keeps an agent shell out of every `agents` form but a plain listing).
  if (args.includes("--latest")) return runAgentsLatest(args, commands, fail);
  return runAgents(args, commands, fail, (target) => recordPersonOpAudit(context.stateDir, "trust", context.conductorPeer ? "conductor" : "user", target));
}

function piReceiptSelector({ selector, cwd }: CommandContext): string | undefined {
  if (!selector) return;
  return /^p_[0-9a-f]+$/.test(selector) ? selector : shellQuote(cwd);
}

/** Inspect the same layers the loader validated. A tracked command is inert. */
function piCommandSources(cwd: string): string[] {
  const layers = readInstanceConfigLayers(cwd);
  const effective = loadConfig(cwd, layers).pi.cmd;
  const sources: string[] = [];
  for (const { name, raw } of layers) {
    const argv = (raw.pi as { cmd?: unknown } | undefined)?.cmd;
    if (!Array.isArray(argv) || !argv.length) continue;
    const tracked = configTracked(cwd, name);
    if (tracked === undefined) throw new Error("unconfirmed pi.cmd source");
    if (!tracked) sources.push(name);
  }
  if (!!effective?.length !== !!sources.length) throw new Error("unconfirmed pi.cmd selection");
  return sources;
}

/** Only the published data next to the connected daemon's bundle, bound to its release. */
function runtimeVerifiesPi(bundle: unknown, release: unknown, version: string): boolean | undefined {
  if (typeof bundle !== "string" || !isAbsolute(bundle) || !bundle.endsWith("/plugins/agent-hub/server.js")) return;
  const fd = openSync(join(dirname(bundle), "compat.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_COMPAT_TABLE_BYTES) return;
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) return;
    const table = parsePublishedTable(JSON.parse(bytes.toString("utf8", 0, stat.size)));
    const pi = table?.entries.pi;
    if (table?.release !== release || !pi || pi.referenceOnly || pi.gate !== "contract") return;
    return pi.verified.includes(version);
  } finally { closeSync(fd); }
}

// Never start a project or reload settings just to print an install receipt.
const RECEIPT_TIMEOUT_MS = 2_000;
async function piRuntimeAdoption(context: CommandContext, version: string): Promise<PiInstallContext> {
  const selector = piReceiptSelector(context);
  const command = selector ? `ahub --project ${selector}` : "ahub";
  const result: PiInstallContext = { command, sources: [], adoption: "unconfirmed" };
  try { result.sources = piCommandSources(context.cwd); }
  catch { result.adoption = "reload"; }
  try {
    const hub = await context.connectOnce(RECEIPT_TIMEOUT_MS);
    try {
      const { ok, status } = await hub.request({ t: "status" }, RECEIPT_TIMEOUT_MS);
      if (ok === false || !hub.isOpen || !hub.instanceId || status?.instanceId !== hub.instanceId || status.cwd !== context.cwd) return result;
      const unsettled = (row: { key: string }) => row.key === COMPAT.pi.config || COMPAT.pi.config.startsWith(row.key + ".");
      if (!Array.isArray(status.retainedConfig) || status.retainedConfig.some(unsettled) || status.pendingRestart?.some(unsettled)) {
        result.adoption = "reload";
      }
      const verifies = runtimeVerifiesPi(status.pluginBundle, status.version, version);
      if (verifies === false) result.adoption = "incompatible";
      else if (verifies && result.adoption !== "reload") result.adoption = "verified";
    } finally { hub.close(); }
  } catch { /* A missing runtime or unreadable release table cannot confirm adoption. */ }
  return result;
}

async function installPi(args: string[], context: CommandContext): Promise<void> {
  const { printOutput } = context;
  const fail: CommandContext["fail"] = context.fail;
  const selector = piReceiptSelector(context);
  const [kind, requested, ...rest] = args;
  const version = requested ?? newestVerifiedPiVersion();
  if (kind !== COMPAT.pi.probe[0] || rest.length || !(COMPAT.pi.verified as readonly string[]).includes(version)) {
    const versions = COMPAT.pi.verified.join(", ");
    if (selector) fail(`usage: ahub --project ${selector} agents install pi [<verified-version>] (verified: ${versions})`);
    fail(`usage: ahub agents install pi [<verified-version>] (verified: ${versions})`);
  }
  try {
    const { installPinnedPi } = await import("../../pi/install.ts");
    const pinned = await installPinnedPi(version);
    const receipt = await piRuntimeAdoption(context, version);
    printOutput(renderLifecycleReceipt({ title: "Pi install", lines: piInstallReceiptLines(pinned, receipt) }), false);
  } catch {
    const reason = `Pi ${version} install could not be verified. Check the registry and matching install files, then retry with`;
    if (selector) fail(`${reason} ahub --project ${selector} agents install pi ${version}.`);
    fail(`${reason} ahub agents install pi ${version}.`);
  }
}
