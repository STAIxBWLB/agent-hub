import type { CommandContext } from "../command-context.ts";
import { cleanArevCommandInput, type ArevCommandInput } from "../../hub/arev-range.ts";
import { Report, type Span } from "../console-state.ts";

const text = (value: string | undefined, max = 512): string | undefined => {
  if (!value || !value.trim() || !value.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(value) || Buffer.byteLength(value) > max) return;
  return value;
};
const record = (value: string | undefined) => value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
const base = (value: string | undefined) => value && /^[a-f0-9]{40}$/.test(value) ? value : undefined;
const presentation = (word: string) => ["--json", "--full", "--color=auto", "--color=always", "--color=never"].includes(word);

// used-by: test/arev-review-2004.test.ts
export function parseArevArgs(args: readonly string[]): ArevCommandInput | undefined {
  if (args.some(word => !word.isWellFormed())) return;
  const id = args[0];
  const op = args[1];
  if (!id || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) || !op) return;
  const task = Number(id);
  if (["host", "packet", "run", "show", "record", "gate"].includes(op)) {
    return args.slice(2).every(presentation) ? cleanArevCommandInput({ op, id: task }) : undefined;
  }
  if (!["resolve", "decide"].includes(op)) return;
  const rest = args.slice(2);
  const finding = op === "resolve" ? text(rest[0], 4096) : undefined;
  const words = op === "resolve" ? rest.slice(1) : rest;
  if (op === "resolve" && !finding) return;
  const values = new Map<string, string[]>();
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (presentation(word)) continue;
    if (!["--record", "--base", "--as", "--issue", "--evidence", "--rationale"].includes(word)) return;
    const value = words[++i];
    if (value === undefined || presentation(value) || value.startsWith("--")) return;
    const list = values.get(word) ?? [];
    list.push(value);
    values.set(word, list);
  }
  const one = (name: string) => {
    const list = values.get(name);
    return list?.length === 1 ? list[0] : undefined;
  };
  const allowed = (names: string[]) => [...values.keys()].every(name => names.includes(name))
    && [...values.entries()].every(([name, list]) => list.length === 1 || name === "--evidence" && names.includes(name));
  const as = one("--as"), rationale = one("--rationale");
  if (rationale !== undefined && !text(rationale, 4000)) return;
  if (op === "decide") {
    const expectedRecord = record(one("--record")), expectedBase = base(one("--base"));
    if (!allowed(["--as", "--rationale", "--record", "--base"]) || !["redesign", "narrow", "split", "continue"].includes(as ?? "") || !text(rationale, 4000)
      || values.has("--record") && !expectedRecord || values.has("--base") && !expectedBase || expectedRecord && expectedBase) return;
    return cleanArevCommandInput({
      op, id: task, as, rationale,
      ...(expectedRecord ? { record: expectedRecord } : {}), ...(expectedBase ? { base: expectedBase } : {}),
    });
  }
  const expectedRecord = record(one("--record")), issue = one("--issue"), evidence = values.get("--evidence");
  if (!allowed(["--as", "--record", "--issue", "--evidence", "--rationale"]) || !["accepted", "fixed", "false_positive", "deferred"].includes(as ?? "") || !expectedRecord
    || issue !== undefined && !text(issue) || evidence && (evidence.length > 8 || evidence.some(item => !text(item)))) return;
  return cleanArevCommandInput({
    op, id: task, finding, record: expectedRecord, as,
    ...(issue ? { issue } : {}), ...(evidence?.length ? { evidence } : {}), ...(rationale ? { rationale } : {}),
  });
}

function renderArevResult(data: any, columns?: number, _now?: number, ascii = false): Span[][] {
  if (typeof data === "string") return new Report(columns, ascii).header("ahub", "AREV").note(data, "value").lines();
  const out = new Report(columns, ascii).titled("ahub", "AREV", data?.task ? `#${data.task}` : undefined);
  const gate = data?.gate;
  const rows: [string, unknown][] = [
    ["operation", data?.op ?? "show"],
    ["status", data?.status ?? (gate?.ok === true ? "gate passed" : gate?.ok === false ? "gate open" : "unknown")],
    ["head", data?.head ?? "-"],
    ["PR", data?.pr ?? "none"],
    ["record", data?.record ?? "none"],
    ["host", [data?.host, data?.model].filter(Boolean).join(" / ") || "-"],
    ["ledger revision", data?.revision ?? "-"],
  ];
  out.section("Review").kv(rows);
  if (gate && Array.isArray(gate.open)) out.section("Gate", String(gate.open.length)).note(gate.open.length ? gate.open.join("\n") : "no open gate items", "value");
  if (data?.event) out.section("Provider event").kv([["type", data.event.type ?? "unknown"], ["choice", data.event.as ?? "-"], ["finding", data.event.finding ?? "-"], ["actor", data.event.actor ?? "-"]]);
  if (data?.coverage) out.section("Coverage").kv([["reviewed", Array.isArray(data.coverage.reviewed) ? data.coverage.reviewed.length : "unknown"], ["skipped", Array.isArray(data.coverage.skipped) ? data.coverage.skipped.length : "unknown"]]);
  return out.lines();
}

export async function run(context: CommandContext): Promise<void> {
  const { args, fail, outputOptions, showToolText, taskOp } = context;
  const input = parseArevArgs(args);
  if (!input) return fail("usage: ahub arev <task> host|packet|run|show|record|gate [--json]; resolve <finding> --record <id> --as accepted|fixed|false_positive|deferred; decide --as redesign|narrow|split|continue --rationale <text>; run `ahub help arev` for every flag");
  const text = await taskOp("arev", input, false, undefined, input.op === "run" ? 60_000 : undefined);
  showToolText(renderArevResult, text, outputOptions());
}
