/** The task owns the subject. The extra pins on writes are comparisons, never overrides. */
type Pins = { id: number; head: string; base: string };
export type ArevCommandInput =
  | { op: "host" | "packet" | "show" | "gate"; id: number }
  | (Pins & { op: "run" })
  | (Pins & { op: "record"; record: string });

export type ArevInstruction = Pins & { revision: string; rationale: string } & (
  | { op: "resolve"; pr: number | "none"; record: string; finding: string; as: "accepted" }
  | { op: "decide"; pr: number; record: string | null; as: "redesign" | "split" | "continue" | "narrow" }
);

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function commit(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}
function digest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** No task RPC, even the console's, carries an instruction. */
export function cleanArevCommandInput(value: unknown): ArevCommandInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { id, op, head, base, record } = value as Record<string, unknown>;
  if (!positive(id)) return;
  const keys = Object.keys(value);
  if (keys.length === 2 && (op === "host" || op === "packet" || op === "show" || op === "gate")) return { id, op };
  if (!commit(head) || !commit(base)) return;
  if (keys.length === 4 && op === "run") return { op, id, head, base };
  if (keys.length === 5 && op === "record" && digest(record)) return { op, id, head, base, record };
}

function numberOf(word?: string) {
  return word && /^[1-9]\d*$/.test(word) && positive(Number(word)) ? Number(word) : undefined;
}

export function parseArevArgs(args: readonly string[]) {
  const [task, op, ...tail] = args.filter(word => word !== "--json" && word !== "--ascii" && !/^--color=(always|auto|never)$/.test(word));
  const id = numberOf(task);
  if (!id) return;
  // These two forms only select a pending exact instruction. Never put the rationale in shell argv.
  if ((op === "resolve" || op === "decide") && tail.length === 0) return { op, id } as const;
  if (!tail.length) return cleanArevCommandInput({ id, op });
  const [h, head, b, base, r, record] = tail;
  if (h !== "--head" || b !== "--base") return;
  if (tail.length === 4) return cleanArevCommandInput({ id, op, head, base });
  if (tail.length === 6 && r === "--record") return cleanArevCommandInput({ id, op, head, base, record });
}

/** Called only on the literal, screened transcript words, never a model's intent argv. */
export function arevInstruction(args: readonly string[]): ArevInstruction | undefined {
  const [task, op, ...tail] = args;
  const id = numberOf(task);
  const finding = op === "resolve" ? tail.shift() : undefined;
  const [p, thread, h, head, b, base, r, record, v, revision, a, as, why, ...words] = tail;
  const pr = thread === "none" ? thread : numberOf(thread);
  if (!id || p !== "--pr" || !pr || h !== "--head" || !commit(head) || b !== "--base" || !commit(base)
    || r !== "--record" || v !== "--revision" || !digest(revision) || a !== "--as" || why !== "--rationale"
    || !words.length || words.some(word => !word || word.startsWith("--"))) return;
  const rationale = words.join(" ");
  if (rationale.length > 500 || !rationale.trim() || !rationale.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(rationale)) return;
  const pins = { id, head, base, revision, rationale };
  if (op === "resolve" && as === "accepted" && digest(record) && finding && !finding.startsWith("--")
    && finding.length <= 512 && finding.isWellFormed() && !/[\s\p{Cc}\p{Cf}]/u.test(finding))
    return { ...pins, op, pr, record, finding, as };
  if (op === "decide" && pr !== "none" && (digest(record) || record === "none")
    && (as === "redesign" || as === "split" || as === "continue" || as === "narrow"))
    return { ...pins, op, pr, record: record === "none" ? null : record, as };
}

/** A CLI selector only narrows a transcript command. Invalid words must not be echoed. */
export function arevSelectorRefusal(msg: Record<string, unknown>, argv: readonly string[] | undefined,
  prompt: string, session: string | undefined): string | undefined {
  const exact = /^run +arev(?: |$)/.test(prompt);
  if (msg.arev === undefined && argv?.[0] !== "arev" && !exact) return;
  const action = exact && argv?.[0] === "arev" ? arevInstruction(argv.slice(1)) : undefined;
  if (!action || msg.handoff !== undefined || !session || msg.session !== session
    || msg.arev !== undefined && msg.arev !== action.id + ":" + action.op)
    return "AREV requires the matching exact instruction. Check ahub help arev and confirm one current action.";
}
