import { retainedLaunchWarning } from "./native-cli-retained.ts";
import { printLaunchCheck } from "../../cli/launch-check.ts";
import { Report } from "../../cli/report-layout.ts";
import { asciiMarkers } from "../../cli/output-standard.ts";
import { toolWriteUnknownReply } from "../../hub/tool-request.ts";
import type { PiReceiptPreview } from "../../pi/receipt-abandonment.ts";
import { parsePiFlags, parsePiReceiptAction } from "./native-cli-pi.ts";
import type { NativeCliEntryContext } from "./native-cli-entry-types.ts";

type ReceiptReply = { ok: false; error: string } | (PiReceiptPreview & { ok: true; abandoned: boolean });

async function runPiReceiptAction(ctx: NativeCliEntryContext, action: { confirm?: string }): Promise<void> {
  if (ctx.instance) return ctx.fail("Pi receipt abandonment does not accept --as");
  if (!ctx.person) return ctx.fail("Only a person can inspect or abandon Pi receipts");
  const hub = await ctx.connect();
  const request = { t: "pi_receipts", peer: "pi", ...action };
  let reply: ReceiptReply;
  try { reply = await hub.request(request); }
  catch (error) {
    if (action.confirm === undefined) throw error;
    reply = { ok: false, error: String(toolWriteUnknownReply(request).error) };
  } finally { hub.close(); }
  if (reply.ok !== true) return ctx.fail(reply.error);
  const { sessions, count, fingerprint, abandoned } = reply;
  // Never print a confirmation command for a partial or malformed preview.
  if (abandoned !== !!action.confirm || !Array.isArray(sessions)
    || sessions.some(row => typeof row?.session !== "string" || !Number.isSafeInteger(row.count) || row.count < 1
      || !Array.isArray(row.tools) || row.tools.some(tool => typeof tool !== "string" || /[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]/u.test(tool)))
    || count !== sessions.reduce((sum, row) => sum + row.count, 0)
    || (!abandoned && count && (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)))) {
    return ctx.fail("Could not verify the Pi receipt summary. Inspect the current selection with ahub pi --abandon-receipts");
  }
  const report = new Report(process.stdout.columns || undefined, asciiMarkers(process.env));
  if (!count) report.note("No pending Pi receipts.");
  else {
    report.note(abandoned ? `Abandoned ${count} Pi receipts. Pi remains offline.` : `${count} pending Pi receipts.`, "value");
    for (const row of sessions) {
      const session = JSON.stringify(row.session).replace(/[\p{Zl}\p{Zp}\p{Cf}]/gu, " ");
      report.note(`Session ${session}  ${row.count}  ${row.tools.join(", ")}`, "value");
    }
    report.note("These calls may already have taken effect. Abandonment permanently blocks replay and cannot undo effects.", "warning");
    if (!abandoned) report.next(`ahub pi --abandon-receipts --confirm ${fingerprint}`);
  }
  console.log(report.render(false).join("\n"));
}

export async function runPiEntry(ctx: NativeCliEntryContext): Promise<void> {
  const peer = ctx.instance ?? "pi";
  const { args, cwd, stateDir, unattendedEnv, projectConfig, connect, fail, execWithEnv } = ctx;
  const receipts = parsePiReceiptAction(args);
  if (receipts) return runPiReceiptAction(ctx, receipts);
  if (args.includes("--replace-session") && !ctx.person) return fail("Only a person can replace a Pi session");
  const { launcherPreview, startModeOf, readControl, prepareTerminalLaunch, registerTerminalLaunch } = ctx.helpers;
  // --headless is --mode headless everywhere this command goes: the preview, the hub and the conductor path.
  if (args.includes("--headless") && !args.includes("--mode")) args.splice(args.indexOf("--headless"), 1, "--mode", "headless");
  if (args.includes("--print-command") || args.includes("--dry-run")) {
    try { return console.log(JSON.stringify(launcherPreview("pi", args, cwd, stateDir, unattendedEnv), null, 2)); }
    catch { fail("cannot preview launch: invalid arguments or configuration (details withheld to protect credentials)"); }
  }
  const flags = parsePiFlags(args, fail);
  const acceptedMode = ctx.helpers.readControl(stateDir)?.startModes?.[peer];
  // #269: with no flag, Pi's start mode decides, and that is its TUI unless a person set headless.
  const options = { ...flags, mode: flags.mode ?? (ctx.instance ? "headless" : acceptedMode ?? startModeOf(projectConfig().peers, "pi")) };
  if (ctx.instance && options.mode !== "headless") fail("extra Pi instances require headless mode");
  if (flags.mode === undefined && options.mode === "tui" && !(process.stdin.isTTY && process.stdout.isTTY)) {
    // The default asked for the TUI and there is no terminal here (the console's command line, a script): the hub
    // opens one, or says how to. It is never downgraded to headless. The fixed command carries no option, so one
    // that was given needs a terminal of its own. An explicit --mode tui is taken at its word, as before.
    if (Object.keys(flags).length) fail("Pi's TUI needs a terminal, and these options are not passed to one the hub opens: run this in a terminal, or add --mode headless");
    const hub = await connect();
    try {
      const snapshot = (await hub.request({ t: "status" })).status;
      const warning = retainedLaunchWarning(snapshot, peer, ctx.definition); if (warning) console.error(warning);
      const reply = await hub.request({ t: "peer_start", peer }, 35_000);
      if (reply.ok !== true) {
        const error = String(reply.error ?? "pi start refused");
        fail(/unknown (?:control )?(?:message|request|command)(?:\b|:)|this hub does not know "peer_start"/i.test(error) ? `${error}; upgrade the running hub, or run ahub pi --mode headless` : error);
      }
      return console.log(reply.already ? "pi is already attached" : reply.opened ? `pi: opened a terminal running ${reply.command}; it attaches when its TUI is ready` : 'pi attached (headless). Talk to it with: ahub say @pi "..."');
    } finally { hub.close(); }
  }
  const hub = await connect();
  const snapshot = (await hub.request({ t: "status" })).status;
  const warning = retainedLaunchWarning(snapshot, peer, ctx.definition); if (warning) console.error(warning);
  if (options.mode === "tui") printLaunchCheck(snapshot, peer, ctx.definition, "tui");
  const res = await hub.request({ t: "start", peer, args: options, operationId: process.env.AGENTHUB_RECOVERY_OPERATION });
  hub.close();
  if (!res.ok) fail(res.error);
  if (options.mode === "tui") {
    const launch = res.launch;
    if (!launch || typeof launch.cmd !== "string" || !Array.isArray(launch.args) || !launch.args.every((a: unknown) => typeof a === "string") || !launch.env || typeof launch.env !== "object") fail("Pi TUI launch metadata was not verified");
    const launchEnv = { ...(launch.env as NodeJS.ProcessEnv) };
    delete launchEnv.AGENTHUB_RECOVERY_OPERATION;
    delete launchEnv.AGENTHUB_UNATTENDED;
    const control = readControl(stateDir);
    if (control?.instanceId) {
      const terminal = await prepareTerminalLaunch(peer, cwd, stateDir, control.instanceId);
      if (terminal) {
        const registration = await connect();
        try { await registerTerminalLaunch(registration, terminal, process.env.AGENTHUB_RECOVERY_OPERATION); }
        finally { registration.close(); }
      }
    }
    return execWithEnv(launch.cmd, launch.args, launchEnv);
  }
  console.log(res.already ? `${peer} is already attached` : `${peer} attached (headless). Talk to it with: ahub say @${peer} "..."`);
}
