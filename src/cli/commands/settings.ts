import { terminalText } from "../console-state.ts";
import { parseSettingsEditArgs, runSettingsEdit, SETTINGS_EDIT_USAGE } from "../settings-edit.ts";
import { renderSdlcSetting, renderSettingsConfirmation, renderSettingsPreview, renderSettingsReceipt, renderSettingsRejected, renderSettingsRows } from "../settings-output.ts";
import { parseSettingText, settingDef, undoableDef, type SettingRow } from "../../hub/settings.ts";
import { createInterface } from "node:readline/promises";
import { refuseNeverAskWithoutYes } from "../commands/shared-refusals.ts";
import { asciiMarkers, permissionBoundary, type Span } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, caller, connect, liveTest, localDeclarations, outputOptions, printOutput, warn } = context;
    const fail: CommandContext["fail"] = context.fail;
    const display = outputOptions([]);
    const ascii = asciiMarkers(process.env, process.argv.includes("--ascii"));
    const show = <T>(render: (data: T, columns?: number, now?: number, ascii?: boolean) => Span[][], data: T) =>
      printOutput(render(data, display.columns, Date.now(), ascii), display.color);
    const receipt = (title: string, ...lines: string[]) => show(renderSettingsReceipt, { title, lines });
    // #689: structural config edits (instances, review, snapshots, approvals, context.gate, sdlc.toml) and their backups. The hub validates and writes.
    if (args[0] === "edit" || args[0] === "backups") {
      // A command line the parser refuses never reaches the hub, not even as a connection.
      const early = args[0] === "backups" ? (args.length > 2 || (args[1] !== undefined && args[1] !== "--json") ? SETTINGS_EDIT_USAGE : undefined) : (() => { const parsed = parseSettingsEditArgs(args.slice(1)); return typeof parsed === "string" ? parsed : undefined; })();
      if (early) fail(early);
      const hub = await connect();
      try {
        const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
        const lines: string[] = [];
        const jsonBackups = args[0] === "backups" && args[1] === "--json";
        const flush = () => {
          if (lines.length) show(renderSettingsReceipt, { title: args[0] === "backups" ? "Settings backups" : "Settings edit", lines: lines.splice(0) });
        };
        const usage = await runSettingsEdit(args, {
          request: async message => {
            flush();
            const reply = await hub.request(message, 35_000);
            if (reply.ok !== true) {
              const error = String(reply.error ?? "config edit refused");
              fail(/unknown (?:control )?(?:message|request|command)(?:\b|:)|this hub does not know "config_edit/i.test(error) ? `${error}; upgrade and restart the running hub to use ahub settings edit` : error);
            }
            return reply;
          },
          ask: async prompt => { flush(); if (!rl) return null; try { return await rl.question(prompt); } catch { return null; } },
          print: line => {
            if (jsonBackups) process.stdout.write(terminalText(line) + "\n");
            else lines.push(terminalText(line));
          },
        }).finally(() => { flush(); rl?.close(); });
        if (usage) fail(usage);
      } finally { hub.close(); }
      return;
    }
    const usage = "usage: ahub settings [list] [--json] | get <key> [--json] | set <key> <value|inherit> [--yes] [--preview] | undo | reload | edit <file> ... | backups";
    const flags = args.filter((arg) => arg.startsWith("--")), [sub = "list", key, text, ...extra] = args.filter((arg) => !arg.startsWith("--"));
    const allowed: Record<string, string[]> = { list: ["--json"], get: ["--json"], set: ["--yes", "--preview", "--now"], undo: [], reload: [] };
    if (!Object.hasOwn(allowed, sub) || flags.some((flag) => !allowed[sub]!.includes(flag)) || extra.length) fail(usage);
    if ((sub === "get" && (!key || text !== undefined)) || (sub === "set" && (!key || text === undefined)) || ((sub === "list" || sub === "undo" || sub === "reload") && key !== undefined)) fail(usage);
    const { scope: settingScope, error: settingScopeError } = localDeclarations();
    const sdlcRead = sub === "get" && ["sdlc.mode", "sdlc.required_checks"].includes(key ?? "");
    const def = key === undefined || sdlcRead ? undefined : settingDef(key, settingScope.instances, settingScope.catalog);
    if (typeof def === "string") fail(settingScopeError && def.startsWith("unknown setting") ? `${key}: ${def}; the project config could not be read: ${settingScopeError}` : `${key}: ${def}`);
    if (flags.includes("--now") && (typeof def !== "object" || def.group !== "Roster")) fail(usage);
    if (sub === "set" && key === "instructed.mode" && (caller.role !== "console" || liveTest || !process.stdin.isTTY)) fail("instructed.mode is changed only by the person in a terminal");
    const value = sub === "set" ? parseSettingText(def!, text!) : undefined;
    const peer = def?.group === "Permissions" || def?.group === "Roster" ? def.path.at(-1)! : undefined;
    if (sub === "set" && value === "never-ask" && !flags.includes("--preview")) {
      if (!flags.includes("--yes")) refuseNeverAskWithoutYes(fail);
      warn(`never-ask: ${permissionBoundary(peer!, settingScope.instances, settingScope.catalog)}: approval prompts are disabled`);
    }
    const hub = await connect();
    try {
      const request = async (message: Record<string, unknown>) => {
        const reply = await hub.request(message, 35_000);
        if (reply.ok !== true) {
          const error = String(reply.error ?? "settings request refused");
          fail(/unknown (?:control )?(?:message|request|command)(?:\b|:)|this hub does not know "settings_/i.test(error) ? `${error}; upgrade the running hub to use ahub settings` : error,reply.refusalAudited===true,reply.authorityRefused);
        }
        return reply;
      };
      if (sdlcRead) {
        const view = await request({ t: "settings_get" }), entry = view.sdlc?.[key!];
        if (!entry || !Object.hasOwn(entry, "value") || !Object.hasOwn(entry, "fileValue")) fail("running hub lacks SDLC settings reads; upgrade and restart it first");
        if (flags.includes("--json")) return console.log(JSON.stringify({ key, ...entry }, null, 2));
        return show(renderSdlcSetting, { key: key!, value: entry.value, fileValue: entry.fileValue, problem: entry.problem });
      }
      if (sub === "reload") {
        let result = await request({ t: "settings_reload" });
        const confirmation = result.confirmation;
        if (Array.isArray(result.rejected) && result.rejected.length) show(renderSettingsRejected, result.rejected);
        if (confirmation !== undefined) {
          if (!confirmation || typeof confirmation.token !== "string" || !confirmation.token || confirmation.token.length > 256 || !Array.isArray(confirmation.keys) || !confirmation.keys.length || confirmation.keys.length > 200 || confirmation.keys.some((key: unknown) => typeof key !== "string" || key.length > 160)) fail("invalid reload confirmation; guarded settings were not applied");
          const fullValue = (value: unknown): boolean => {
            if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 16_384) return false;
            if (value === "(unset)") return true;
            try { JSON.parse(value); return true; } catch { return false; }
          };
          if (Buffer.byteLength(JSON.stringify(result), "utf8") > 131_072 || new Set(confirmation.keys).size !== confirmation.keys.length || !Array.isArray(confirmation.changes) || confirmation.changes.length !== confirmation.keys.length || confirmation.changes.some((change: unknown, index: number) => {
            if (!change || typeof change !== "object" || Array.isArray(change)) return true;
            const row = change as Record<string, unknown>;
            return row.key !== confirmation.keys[index] || !fullValue(row.before) || !fullValue(row.after) || (row.effect !== undefined && (typeof row.effect !== "string" || Buffer.byteLength(row.effect, "utf8") > 2048));
          })) fail("reload preview is incomplete or unavailable; upgrade the running hub and run ahub settings reload again to review every full value; guarded settings were not applied");
          const token = confirmation.token;
          show(renderSettingsConfirmation, confirmation.changes);
          if (!process.stdin.isTTY || !process.stdout.isTTY) fail("guarded settings need an interactive person's terminal; run ahub settings reload there; guarded settings were not applied");
          const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
          const ended = new AbortController();
          rl.once("close", () => ended.abort());
          let accepted = false;
          try { accepted = (await rl.question("Apply guarded settings? [y/N] ", { signal: AbortSignal.any([AbortSignal.timeout(30_000), ended.signal]) })).trim().toLowerCase() === "y"; }
          catch { /* EOF, cancellation and a missed confirmation deadline grant nothing. */ }
          finally { rl.close(); }
          if (!accepted) return receipt("Settings reload", "guarded settings were not applied");
          result = await request({ t: "settings_reload", confirm: token });
          if (result.confirmation !== undefined) fail("reload candidate changed; run ahub settings reload again to review it; guarded settings were not applied");
          if (Array.isArray(result.rejected) && result.rejected.length) show(renderSettingsRejected, result.rejected);
        }
        return receipt("Settings reload", result.text ?? "configuration reloaded");
      }
      if (sub === "undo") {
        const view = await request({ t: "settings_get" }), undoDef = undoableDef(view.undo, settingScope.instances, settingScope.catalog);
        // A roster undo of a declared peer needs its confirmation prompt; without readable declarations, refuse rather than skip it.
        if (typeof undoDef === "string" && settingScopeError) fail(`pending undo ${String(view.undo)}: ${undoDef}; the project config could not be read: ${settingScopeError}`);
        const rosterPeer = typeof undoDef !== "string" && undoDef.group === "Roster" ? undoDef.path[1] : undefined;
        let confirm: string | undefined;
        if (typeof undoDef !== "string" && undoDef.managed === "autonomy") {
          if (!process.stdin.isTTY) fail("undoing project autonomy requires a person's terminal confirmation");
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try { confirm = (await rl.question("Type autonomy to undo the complete preset change: ")).trim(); } finally { rl.close(); }
        }
        if (rosterPeer) {
          if (!process.stdin.isTTY) fail("undoing a roster setting needs confirmation in a terminal; use ahub settings set for an explicit scripted change");
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try { confirm = (await rl.question(`Type ${rosterPeer} to confirm this roster undo: `)).trim(); } finally { rl.close(); }
        }
        return receipt("Settings undo", (await request({ t: "settings_undo", ...(confirm ? { confirm } : {}) })).text ?? "setting restored");
      }
      if (sub === "set" && flags.includes("--preview")) {
        const preview = await request({ t: "settings_preview", key, value });
        return show(renderSettingsPreview, preview);
      }
      if (sub === "set") {
        const reply = await request({ t: "settings_set", key, value, now: flags.includes("--now"), ...(flags.includes("--yes") && peer ? { confirm: peer } : {}) });
        return receipt("Settings set", reply.text ?? "setting saved", ...(typeof reply.note === "string" && reply.note ? [reply.note] : []));
      }
      const view = await request({ t: "settings_get" });
      const rows = (view.rows as SettingRow[]).filter((row) => sub === "list" || row.key === key);
      if (flags.includes("--json")) return console.log(JSON.stringify(sub === "get" ? rows[0] : { rows, pendingRestart: view.pendingRestart ?? [], ...(view.undo ? { undo: view.undo } : {}) }, null, 2));
      show(renderSettingsRows, { rows, detail: sub === "get", ...(sub === "list" ? { pendingRestart: view.pendingRestart, undo: view.undo } : {}) });
    } finally { hub.close(); }
  }
