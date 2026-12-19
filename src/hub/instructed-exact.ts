import { stampTargets } from "./specs-stamp-targets.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { parseModelCommand } from "../cli/model.ts";
import { parseStudyArgs } from "../cli/study.ts";
import { SCREEN_TIMEOUT_MS } from "./screen-deadline.ts";

export const INSTRUCTION_CHILD_TIMEOUT_MS = 30_000;
export const INSTRUCTION_CONTROL_TIMEOUT_MS = INSTRUCTION_CHILD_TIMEOUT_MS + 3 * SCREEN_TIMEOUT_MS + 5_000;

/** Parse only the explicit skill's `run` form; no shell syntax or implicit quoting is accepted. */
export function parseExactInstruction(args: string): string[] | undefined {
  if (!args.isWellFormed() || /[\p{Cc}\p{Cf}'"\\$`<>&]/u.test(args)) return;
  const words = args.trim().split(/ +/u);
  if (words[0] !== "run" || !words[1] || words[1]!.startsWith("-")) return;
  return words.slice(1);
}

/** A missing machine-local setting uses intent mode; malformed values never enable it. */
export function instructedMode(value: unknown): "off" | "exact" | "intent" {
  if (value === undefined) return "intent";
  if (value === "off" || value === "exact" || value === "intent") return value;
  throw new Error("instructed.mode must be off, exact or intent");
}

/** `start=YYYY-MM-DD`, `cut=...`, `ship=...` (each once, a real calendar day or `none`) to the release fields the hub validates. Undefined for anything else. */
function releaseDates(words: readonly string[]): Record<string, number | null> | undefined {
  const keys: Record<string, string> = { start: "plannedStart", cut: "cut", ship: "ship" }, out: Record<string, number | null> = {};
  if (words.length < 1 || words.length > 3) return;
  for (const word of words) {
    const m = /^(start|cut|ship)=(\d{4}-\d{2}-\d{2}|none)$/.exec(word);
    if (!m || Object.hasOwn(out, keys[m[1]!]!)) return;
    if (m[2] === "none") { out[keys[m[1]!]!] = null; continue; }
    const at = Date.parse(`${m[2]}T00:00:00Z`);
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== m[2]) return;
    out[keys[m[1]!]!] = at;
  }
  return out;
}

const word_ok = (w: string): boolean => /^[A-Za-z0-9][A-Za-z0-9 ._,:()\/'-]{0,199}$/.test(w);

/** `launch` replaces `argv` for the child only (operands normalized from the typed words); the receipt still binds `argv`.
 *  `terminal` is the CLI's own argument shape, with angle-bracket placeholders, for a refusal that must not echo the typed words. */
export interface ExactForm { argv: string[]; launch?: string[]; terminal?: string; taskId?: number; targetPeer?: string; screen?: true; titleTarget?: true; study?: { id: string; revision: number } }

/** Typed operands shared by classification and the host-only dispatch. No free text or file inputs. */
export function instructedTaskOperation(argv: readonly string[]) {
  const [command, sub, id, slot, verdict] = argv;
  if (command !== "task" || sub !== "claim" || argv.length !== 5 || !id || !slot
    || !/^[1-9]\d*$/.test(id) || !/^[1-9]\d*$/.test(slot) || !Number.isSafeInteger(Number(id)) || !Number.isSafeInteger(Number(slot))
    || (verdict !== "supported" && verdict !== "unsupported" && verdict !== "unclear")) return;
  return { op: "claim_verdict", taskId: Number(id), slot: Number(slot), verdict } as const;
}
export type InstructedTaskOperation = NonNullable<ReturnType<typeof instructedTaskOperation>>;

/** Closed, syntax-checked forms only. New and unclassified forms never inherit authority. */
export function exactForm(argv: readonly string[]): ExactForm | undefined {
  if (argv.some(word => word === "--as-user" || word.startsWith("--as-user=") || word === "--project" || word.startsWith("--project=") || word === "--live-test")) return;
  const [command, sub, ...tail] = argv;
  const operation = instructedTaskOperation(argv);
  if (operation) return { argv: [...argv], taskId: operation.taskId };
  if (command === "task" && (sub === "assign" || sub === "unassign")) {
    const positional: string[] = [], flags = new Map<string, string>();
    for (let i = 0; i < tail.length; i++) {
      const word = tail[i]!;
      if (word.startsWith("--")) {
        if (!["--role", "--revision"].includes(word) || flags.has(word) || !tail[i + 1]) return;
        flags.set(word, tail[++i]!);
      } else positional.push(word);
    }
    if (positional.length !== (sub === "assign" ? 2 : 1) || !/^[1-9]\d*$/.test(positional[0]!) || !Number.isSafeInteger(Number(positional[0]))) return;
    if (sub === "assign" && !/^[a-z][a-z0-9-]*$/.test(positional[1]!)) return;
    const role = flags.get("--role");
    if (role && !(sub === "assign" ? ["owner", "reviewer", "planner"] : ["owner", "reviewer"]).includes(role)) return;
    const revision = flags.get("--revision");
    if (revision !== undefined && (!/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision)))) return;
    return { argv: [...argv], taskId: Number(positional[0]) };
  }
  if (command === "backlog" && (sub === "pull" || sub === "return") && tail.length === 1 && /^[1-9]\d*$/.test(tail[0]!) && Number.isSafeInteger(Number(tail[0]))) return { argv: [...argv], taskId: Number(tail[0]) };
  if (command === "backlog" && (sub === "pin" || sub === "pull-ready")) {
    const [id, revision, ...rest] = tail;
    if (!id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) || !revision || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) return;
    const reason = sub === "pin" ? rest.slice(1) : rest;
    if (sub === "pin" && !["true", "false"].includes(rest[0] ?? "")) return;
    if (!reason.length || reason.some(word => !word || word.startsWith("--"))) return;
    return { argv: [...argv], taskId: Number(id), screen: true };
  }
  if (command === "backlog" && sub === "add") {
    const [taskClass, ...title] = tail;
    if (taskClass && /^[a-z][a-z0-9_-]*$/.test(taskClass) && title.length && title.every(word => word && !word.startsWith("--"))) return { argv: [...argv], screen: true };
    return;
  }
  if (command === "roadmap" && sub === "state") {
    const [id, state, ...extra] = tail;
    if (!extra.length && id && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) && (state === "done" || state === "dropped")) return { argv: [...argv] };
    return;
  }
  if (command === "study" && sub === "approve") {
    const parsed = parseStudyArgs(argv.slice(1));
    if (!("usage" in parsed) && parsed.op === "approve") return { argv: [...argv], screen: true, study: { id: parsed.id, revision: parsed.revision } };
    return;
  }
  if (command === "title" && sub && /^[a-z][a-z0-9-]*$/.test(sub) && tail.length && tail.every(word => word && !word.startsWith("--"))) return { argv: [...argv], targetPeer: sub, screen: true, titleTarget: true };
  if (command === "model") {
    try { const model = parseModelCommand(argv.slice(1)); if ((model.op === "set" || model.op === "clear") && model.peer) return { argv: [...argv], targetPeer: model.peer }; } catch { return; }
  }
  // #2257: the person types one board release action, with its exact operands, in the conductor's own session. Operand shapes are closed here. A multiword goal and the planned dates
  // are written without quotes (`release plan <name> <revision> start=2026-01-05 cut=2026-02-01 ship=none`) and normalized into the CLI's operands for launch only; the typed words stay the bound instruction.
  if (command === "release" && ["new", "plan", "activate", "freeze", "ship", "drop"].includes(sub ?? "")) {
    const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, count = /^\d{1,9}$/;
    if (sub === "new") {
      const goal = tail.slice(1, -1), text = goal.join(" ");
      return tail.length >= 3 && name.test(tail[0]!) && count.test(tail[tail.length - 1]!) && text.length <= 1000 && goal.every(w => w && !w.startsWith("--") && word_ok(w))
        ? { argv: [...argv], launch: ["release", "new", tail[0]!, text, tail[tail.length - 1]!], terminal: "release new <name> '<goal>' <order>", screen: true } : undefined;
    }
    if (sub === "plan") {
      const dates = tail.length >= 3 && name.test(tail[0]!) && count.test(tail[1]!) ? releaseDates(tail.slice(2)) : undefined;
      return dates ? { argv: [...argv], launch: ["release", "plan", tail[0]!, tail[1]!, JSON.stringify(dates)] } : undefined;
    }
    return tail.length === 2 && name.test(tail[0]!) && count.test(tail[1]!) ? { argv: [...argv] } : undefined;
  }
  // #2253: the person confirms the exact plan digest and the named documents in the conductor's own session; the argv is what they typed, so both are bound by the receipt.
  if (command === "specs" && sub === "stamp") {
    const [flag, digest, ...targets] = tail;
    if (flag === "--apply" && digest && /^[a-f0-9]{64}$/.test(digest) && stampTargets(targets)) return { argv: [...argv] };
    return;
  }
  if (["stop", "pause", "resume"].includes(command ?? "") && argv.length === 2 && sub && /^[a-z][a-z0-9-]*$/.test(sub)) return { argv: [...argv], targetPeer: sub };
  if (command === "settings" && sub === "set" && tail.length >= 2 && tail.length <= 3) {
    const [key, value, flag] = tail;
    if (key && value && (key === "tasks.auto_pull" || key === "tasks.wip_default" || /^tasks\.wip_limits\.[a-z][a-z0-9-]*$/.test(key) || key === "tasks.queue_backpressure.max_queued" || key === "tasks.queue_backpressure.max_oldest_s") && (flag === undefined || flag === "--yes")) return { argv: [...argv] };
  }
  return;
}

export interface InstructedExecution {
  /** Bound by the daemon only for a single task write as the actual peer. */
  taskOperation?: InstructedTaskOperation & { revision: number; board: import("./board.ts").Board };
  /** Exact operands from the consumed transcript. Never accept target names from the control message. */
  stamp?: { digest: string; targets: string[]; pending?: { head: string; documents: number }; spent?: true } | null;
  peer: string; receipt: string; taskId?: number; active: boolean; current(): void; beginStudy?(): void }
/** Host-only provenance follows the actual control request into board writes. */
export const instructedExecution = new AsyncLocalStorage<InstructedExecution>();
// Each execution can write several board rows. A receipt may authorize more than one execution.
// Keep this grouping id local to history, outside the instruction and its authority checks.
const instructionUses = new WeakMap<InstructedExecution, string>();
export function instructedHistory(by: string, target?: "task", id?: number): { instructed: true; instructedPeer: string; instructionReceipt: string; instructionUse?: string } | Record<string, never> {
  const context = instructedExecution.getStore();
  if (!context?.active) return {};
  if (context.taskOperation ? target !== "task" || id !== context.taskOperation.taskId || by !== context.peer : by !== "user") return {};
  if (target !== "task") return { instructed: true, instructedPeer: context.peer, instructionReceipt: context.receipt };
  let instructionUse = instructionUses.get(context);
  if (!instructionUse) {
    instructionUse = crypto.randomUUID();
    instructionUses.set(context, instructionUse);
  }
  return { instructed: true, instructedPeer: context.peer, instructionReceipt: context.receipt, instructionUse };
}
