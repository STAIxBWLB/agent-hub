import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { warnLine } from "./warn-line.ts";
import { cliCommandLabel } from "./identity.ts";
import { declaredStateDir, inheritedStateDir, type ProjectContext } from "../hub/project.ts";

/** A malformed declaration is refused where the state is resolved; the audit gate runs before that and must not throw on it. */
function declaredState(root: string): string | undefined {
  try { return declaredStateDir(root); } catch { return undefined; }
}

/** The fallback cwd is not a project. A previous hook's stray spool is not evidence of one either. */
export function hasHookAuditProject({ root, stateDir }: ProjectContext): boolean {
  return existsSync(join(root, ".git")) || existsSync(join(root, ".agenthub", "config.json"))
    || existsSync(join(stateDir, "project.json")) || existsSync(join(stateDir, "status.json"))
    || inheritedStateDir(root) === stateDir || declaredState(root) === stateDir;
}

interface CliAudit {
  v: 1; id: string; at: number; peer: string; command: string; outcome: "run" | "refused" | "invalid" | "delegated"; instructed?: true;
  personOp?: { op: "restart" | "trust"; actor: "user" | "conductor"; target?: string };
}
const MAX_FILES = 256;
const MAX_BYTES = 64 * 1024;
const MAX_ROW_BYTES = 512;
const READY = /^[a-f0-9-]{36}\.json$/;
const PENDING = /^[a-f0-9-]{36}\.tmp$/;
const valid = (row: any): row is CliAudit => row?.v === 1 && typeof row.id === "string" && /^[a-f0-9-]{36}$/.test(row.id)
  && typeof row.at === "number" && Number.isFinite(row.at) && row.at > 0
  && typeof row.peer === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(row.peer) && !/\s/.test(row.peer)
  && typeof row.command === "string" && row.command.length <= 64 && row.command === cliCommandLabel(...splitLabel(row.command))
  && ["run", "refused", "invalid", "delegated"].includes(row.outcome)
  && (row.instructed === undefined || row.instructed === true && row.command === "answer")
  && (row.personOp === undefined || row.personOp && row.peer === "user" && row.outcome === "run"
    && (row.personOp.op === "restart" && row.command === "restart" && row.personOp.target === undefined
      || row.personOp.op === "trust" && row.command === "agents trust" && row.personOp.target !== undefined)
    && (row.personOp.actor === "user" || row.personOp.actor === "conductor")
    && (row.personOp.target === undefined || typeof row.personOp.target === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(row.personOp.target)));
const splitLabel = (label: string): [string, string[]] => { const [command = "unknown", ...args] = label.split(" "); return [command, args]; };

/**
 * An ids-only outbox, published atomically without a writer lock. Concurrent writers can overshoot
 * the checked 256-file / 64 KiB ceiling by at most one bounded row per concurrent writer.
 * Unpublished temp files count against the ceiling, so a crashed writer cannot grow the spool forever.
 */
function reserveCliAudit(stateDir: string, peer: string, command: string, outcome: CliAudit["outcome"], instructed = false, personOp?: CliAudit["personOp"]) {
  const row: CliAudit = { v: 1, id: crypto.randomUUID(), at: Date.now(), peer, command, outcome, ...(instructed ? { instructed: true } : {}), ...(personOp ? { personOp } : {}) };
  if (!valid(row)) throw new Error("invalid CLI audit identifiers");
  const dir = join(stateDir, "cli-audit");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = readdirSync(dir).filter(name => READY.test(name) || PENDING.test(name));
  let bytes = 0;
  for (const name of files) {
    try { bytes += statSync(join(dir, name)).size; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const text = JSON.stringify(row) + "\n";
  if (Buffer.byteLength(text) > MAX_ROW_BYTES || files.length >= MAX_FILES || bytes + Buffer.byteLength(text) > MAX_BYTES) throw new Error("CLI audit outbox is full");
  const pending = join(dir, `${row.id}.tmp`);
  try { writeFileSync(pending, text, { mode: 0o600, flag: "wx" }); }
  catch (error) { try { unlinkSync(pending); } catch { /* only this writer's unpublished file */ } throw error; }
  return {
    id: row.id,
    commit(outcome: CliAudit["outcome"]) {
      if (!valid({ ...row, outcome })) throw new Error("invalid CLI audit identifiers");
      writeFileSync(pending, JSON.stringify({ ...row, outcome }) + "\n", { mode: 0o600 });
      renameSync(pending, join(dir, `${row.id}.json`));
    },
    close() { try { unlinkSync(pending); } catch { /* only this writer's unpublished file */ } },
  };
}

export function recordCliAudit(stateDir: string, peer: string, command: string, outcome: CliAudit["outcome"], instructed = false): void {
  const pending = reserveCliAudit(stateDir, peer, command, outcome, instructed);
  try { pending.commit(outcome); }
  finally { pending.close(); }
}

/** Separate successful-operation receipt. The base CLI audit is intentionally not reused because it is reserved before command effects. */
export function recordPersonOpAudit(stateDir: string, op: "restart" | "trust", actor: "user" | "conductor", target?: string): void {
  try {
    const pending = reserveCliAudit(stateDir, "user", op === "trust" ? "agents trust" : "restart", "run", false, { op, actor, ...(target ? { target } : {}) });
    try { pending.commit("run"); } finally { pending.close(); }
  } catch (error) {
    // The operation already succeeded. Report a bounded cause without echoing private filesystem paths.
    const code = (error as NodeJS.ErrnoException)?.code;
    const cause = error instanceof Error && error.message === "CLI audit outbox is full" ? "outbox full"
      : error instanceof Error && error.message === "invalid CLI audit identifiers" ? "invalid audit identifiers"
      : code && /^E[A-Z0-9]{1,24}$/.test(code) ? code : "outbox write failed";
    warnLine(`operation accepted but its person-step audit could not be saved (${cause})`,
      "Check the cli-audit directory in the project state for space and write access, then check ahub status. The operation succeeded, do not repeat it.");
  }
}

/** Reserve the bounded audit before connecting; old drains never see an unsupported ready row. */
export async function recordDelegatedCliAudit(stateDir: string, peer: string, command: string, features: () => Promise<readonly string[]>): Promise<string> {
  let pending: ReturnType<typeof reserveCliAudit>;
  try { pending = reserveCliAudit(stateDir, peer, command, "delegated"); }
  catch { throw new Error("live-test delegation audit unavailable; nothing was executed"); }
  try {
    let supported = false;
    try { supported = (await features()).includes("cli_audit_delegated"); }
    catch { /* unavailable authentication is not proof of an audit consumer */ }
    try { pending.commit(supported ? "delegated" : "refused"); }
    catch { throw new Error("live-test delegation audit unavailable; nothing was executed"); }
    if (!supported) throw new Error("running hub cannot retain delegated CLI audits; upgrade it from a person's terminal, or use the audited upgrade/recovery path; nothing was executed");
    return pending.id;
  } finally { pending.close(); }
}

/** Rebuild fixed fields only. A failing synchronous sink keeps this file and the unvisited suffix for retry. */
export function drainCliAudits(stateDir: string, retain?: (row: CliAudit) => void): CliAudit[] {
  const dir = join(stateDir, "cli-audit");
  let files: string[];
  try { files = readdirSync(dir).filter(name => READY.test(name)).sort(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const rows: CliAudit[] = [];
  for (const name of files) {
    const path = join(dir, name);
    let row: CliAudit | undefined;
    try {
      if (statSync(path).size <= MAX_ROW_BYTES) {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (valid(parsed) && `${parsed.id}.json` === name) row = { v: 1, id: parsed.id, at: parsed.at, peer: parsed.peer, command: parsed.command, outcome: parsed.outcome, ...(parsed.instructed ? { instructed: true } : {}), ...(parsed.personOp ? { personOp: parsed.personOp } : {}) };
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
    // Keep the sink outside the malformed-file catch. Even a SyntaxError here is a failed append.
    if (row) {
      if (retain) retain(row);
      else rows.push(row);
    }
    try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return rows;
}
