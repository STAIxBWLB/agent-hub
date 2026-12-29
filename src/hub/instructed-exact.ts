import { GOAL_STATES, type GoalState } from "@staix/agent-mem";
import { stampTargets } from "./specs-stamp-targets.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { parseModelCommand } from "../cli/model.ts";
import { parseStudyArgs } from "../cli/study.ts";
import { SCREEN_TIMEOUT_MS } from "./screen-deadline.ts";
import { arevInstruction } from "./arev-command.ts";
import { LABELS } from "./research.ts";

export const INSTRUCTION_CHILD_TIMEOUT_MS = 30_000;
/** #2254: an applying roadmap import reads two GitHub page sets, screens each new milestone and writes them, under the op's own 60 s bound. */
export const INSTRUCTION_IMPORT_CHILD_TIMEOUT_MS = 55_000;
export const INSTRUCTION_CONTROL_TIMEOUT_MS = INSTRUCTION_CHILD_TIMEOUT_MS + 3 * SCREEN_TIMEOUT_MS + 5_000;
/** The applying import's own control round: its longer child plus the same screening and overhead allowance. */
export const INSTRUCTION_IMPORT_CONTROL_TIMEOUT_MS = INSTRUCTION_IMPORT_CHILD_TIMEOUT_MS + 3 * SCREEN_TIMEOUT_MS + 5_000;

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

export interface ExactForm { goal?: GoalOperation; release?: ReleaseInstruction; argv: string[]; taskId?: number; targetPeer?: string; screen?: true; titleTarget?: true; importApply?: true; study?: { id: string; revision: number } }

/** Typed operands shared by classification and host-only dispatch. Screen cancellation text before admission. */
export function instructedTaskOperation(argv: readonly string[]) {
  const [command, sub, id, slot, verdict] = argv;
  if (command === "arev") {
    const input = arevInstruction(argv.slice(1));
    return input ? { op: "arev", taskId: input.id, input: Object.freeze(input) } as const : undefined;
  }
  if (command !== "task") return;
  if (sub === "assign" || sub === "unassign") return assignmentOperation(sub, argv.slice(2));
  if (!id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return;
  if (sub === "escalate" && argv.length === 3) return { op: "escalate", taskId: Number(id) } as const;
  if (sub === "label" && argv.length === 4) {
    const label = LABELS.find(value => value === slot);
    if (label) return { op: "label", taskId: Number(id), label } as const;
    return;
  }
  if (sub === "cancel") {
    const flags = new Map<string, string>();
    for (let i = 3; i < argv.length; i += 2) {
      const flag = argv[i]!, value = argv[i + 1];
      if (!["--reason", "--superseded-by", "--revision"].includes(flag) || flags.has(flag)
        || !value?.trim() || value.startsWith("--")) return;
      flags.set(flag, value);
    }
    const reason = flags.get("--reason"), supersededBy = flags.get("--superseded-by"), revision = flags.get("--revision");
    if (!reason || reason.length > 2000 || Buffer.byteLength(reason) > 4000 || supersededBy && Buffer.byteLength(supersededBy) > 1000
      || revision !== undefined && (!/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision)))) return;
    return { op: "cancel", taskId: Number(id), reason, supersededBy, expected: revision === undefined ? undefined : Number(revision) } as const;
  }
  if (sub !== "claim" || argv.length !== 5 || !slot || !/^[1-9]\d*$/.test(slot) || !Number.isSafeInteger(Number(slot))
    || (verdict !== "supported" && verdict !== "unsupported" && verdict !== "unclear")) return;
  return { op: "claim_verdict", taskId: Number(id), slot: Number(slot), verdict } as const;
}
export type InstructedTaskOperation = NonNullable<ReturnType<typeof instructedTaskOperation>>
  | { op: "review"; taskId: number; verdict: "approved" | "changes_requested"; head?: string };

function assignmentOperation(sub: "assign" | "unassign", tail: readonly string[]) {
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
  const role = flags.get("--role") ?? "owner";
  if (role !== "owner" && role !== "reviewer" && role !== "planner") return;
  const revision = flags.get("--revision");
  if (revision !== undefined && (!/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision)))) return;
  const taskId = Number(positional[0]), expected = revision === undefined ? undefined : Number(revision);
  if (sub === "assign") return { op: sub, taskId, role, target: positional[1]!, expected } as const;
  if (role !== "planner") return { op: sub, taskId, role, expected } as const;
}

const releaseStates = { activate: "active", freeze: "frozen", ship: "shipped", drop: "dropped" } as const;
type Dates = Partial<Record<"plannedStart" | "cut" | "ship", number | null>>;
export type ReleaseInstruction =
  | { op: "new"; name: string; input: { name: string; goal: string; order: number } }
  | { op: "plan" | keyof typeof releaseStates; name: string; revision: number; fields: Dates | { state: typeof releaseStates[keyof typeof releaseStates] } };

export function validReleaseName(name: string): boolean {
  return name.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*(?: [A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(name);
}

// Keep the original transcript words as the receipt. Only the release grammar joins words into operands.
function releaseInstruction(sub: string, tail: string[]): ReleaseInstruction | undefined {
  const count = (word: string | undefined) => word && /^\d+$/.test(word) && Number.isSafeInteger(Number(word)) ? Number(word) : undefined;
  const nameOf = (words: string[]) => {
    const name = words.join(" ");
    return validReleaseName(name) ? name : undefined;
  };
  if (sub === "new") {
    const split = tail.indexOf("--goal"), order = count(tail.at(-1));
    const positional = split === -1 && tail.length === 3;
    if (order === undefined || !positional && (split < 1 || tail.at(-2) !== "--order")) return;
    const name = nameOf(tail.slice(0, positional ? 1 : split));
    const words = positional ? tail.slice(1, 2) : tail.slice(split + 1, -2), goal = words.join(" ");
    if (!name || !goal || goal.length > 1000 || words.some(word => word.startsWith("--"))) return;
    return { op: "new", name, input: { name, goal, order } };
  }
  const end = sub === "plan" ? tail.findIndex(word => word.includes("=")) : tail.length;
  if (end < 2) return;
  const name = nameOf(tail.slice(0, end - 1)), revision = count(tail[end - 1]);
  if (!name || revision === undefined) return;
  if (sub === "plan") {
    const fields: Dates = {};
    for (const word of tail.slice(end)) {
      const match = /^(start|cut|ship)=(none|\d{4}-\d{2}-\d{2})$/.exec(word);
      if (!match) return;
      const key = match[1] === "start" ? "plannedStart" : match[1] === "cut" ? "cut" : "ship";
      if (Object.hasOwn(fields, key)) return;
      const date = match[2]!, ms = date === "none" ? null : Date.parse(date);
      if (ms !== null && (!(ms > 0) || new Date(ms).toISOString().slice(0, 10) !== date)) return;
      fields[key] = ms;
    }
    return { op: sub, name, revision, fields };
  }
  if (!Object.hasOwn(releaseStates, sub)) return;
  const op = sub as keyof typeof releaseStates;
  return { op, name, revision, fields: { state: releaseStates[op] } };
}

/** Closed, syntax-checked forms only. New and unclassified forms never inherit authority. */
export type GoalOperation =
  | { op: "new"; title: string; milestones: string[]; dependencies: string[] }
  | { op: "link"; id: string; task: number }
  | { op: "state"; id: string; state: GoalState }
  | { op: "done" | "take"; id: string };

function instructedGoalOperation(sub: string, words: string[]): GoalOperation | undefined {
  const reference = (word?: string) => /^(?:goal:)?[0-9a-f]{6,32}$/.test(word ?? "") ? word!.replace(/^goal:/, "") : undefined;
  if (sub === "new") {
    const title: string[] = [], milestones: string[] = [], dependencies: string[] = [];
    let part = title;
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      if (word === "--depends" || word === "--milestone") {
        if (!part.length) return;
        if (part !== title) milestones.push(part.join(" "));
        if (word === "--depends") {
          const id = reference(words[++i]);
          if (!id || dependencies.includes(id)) return;
          dependencies.push(id);
          part = title;
        } else part = [];
      } else {
        if (!word.trim() || word.startsWith("-") || (part === title && dependencies.length)) return;
        part.push(word);
      }
    }
    if (!part.length) return;
    if (part !== title) milestones.push(part.join(" "));
    if (milestones.length > 32) return;
    return { op: "new", title: title.join(" "), milestones, dependencies };
  }
  const id = reference(words[0]);
  if (!id) return;
  if ((sub === "done" || sub === "take") && words.length === 1) return { op: sub, id };
  if (words.length !== 2) return;
  const value = words[1]!;
  if (sub === "link" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) return { op: sub, id, task: Number(value) };
  if (sub === "state" && GOAL_STATES.includes(value as GoalState)) return { op: sub, id, state: value as GoalState };
}

export function exactForm(argv: readonly string[]): ExactForm | undefined {
  if (argv.some(word => word === "--as-user" || word.startsWith("--as-user=") || word === "--project" || word.startsWith("--project=") || word === "--live-test")) return;
  const [command, sub, ...tail] = argv;
  if (command === "goal" && sub) {
    const goal = instructedGoalOperation(sub, tail);
    return goal ? { argv: [...argv], screen: true, goal, ...(goal.op === "link" ? { taskId: goal.task } : {}) } : undefined;
  }
  if (command === "release" && sub) {
    const release = releaseInstruction(sub, tail);
    return release ? { argv: [...argv], screen: true, release } : undefined;
  }
  const operation = instructedTaskOperation(argv);
  if (operation) return { argv: [...argv], taskId: operation.taskId, ...(operation.op === "cancel" || operation.op === "arev" ? { screen: true } : {}) };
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
  // #2254: only the applying form needs the person's instruction, and the whole form is the person's own text. A dry run writes nothing,
  // so it stays unproven here and needs no instruction at all.
  if (command === "roadmap" && sub === "import-github") {
    const seen = new Set<string>();
    let apply = false;
    for (let i = 0; i < tail.length; i++) {
      const word = tail[i]!;
      if (seen.has(word)) return;
      if (word === "--apply") { seen.add(word); apply = true; continue; }
      if (word === "--json") { seen.add(word); continue; }
      const repo = word === "--repo" ? tail[i + 1] : undefined;
      if (!repo || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) return;
      seen.add(word); i++;
    }
    return apply ? { argv: [...argv], importApply: true } : undefined;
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
  releaseInput?: { name: string; goal: string; order: number } | ({ id: number; revision: number } & (Dates | { state: typeof releaseStates[keyof typeof releaseStates] }));
  /** Bound by the daemon only for a single task write as the actual peer. */
  taskOperation?: InstructedTaskOperation & { revision: number; board: import("./board.ts").Board };
  /** Exact operands from the consumed transcript. Never accept target names from the control message. */
  stamp?: { digest: string; targets: string[]; pending?: { head: string; documents: number }; spent?: true } | null;
  peer: string; receipt: string; taskId?: number; active: boolean; current(): void; beginStudy?(): void }
/** Host-only provenance follows the actual control request into board writes. */
export const instructedExecution = new AsyncLocalStorage<InstructedExecution>();

/** A task-specific receipt cannot be used for a second task, a different role or a substituted peer. */
export function assignmentInstruction(board: import("./board.ts").Board, by: string, id: unknown,
  op: "assign" | "unassign" | "escalate", role?: string, target?: string, revision?: number): InstructedExecution | undefined {
  const instruction = instructedExecution.getStore(), bound = instruction?.taskOperation;
  if (!bound) return;
  if (!instruction.active || bound.board !== board || instruction.peer !== by || bound.taskId !== id || bound.op !== op
    || (bound.op !== "escalate" && (bound.role !== role || bound.revision !== revision))
    || (bound.op === "assign" && bound.target !== target)) throw new Error("assignment does not match the instruction");
  instruction.current();
  return instruction;
}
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
