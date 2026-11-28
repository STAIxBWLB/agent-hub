import type { AskResult } from "../hub/ask.ts";
import type { QuestionRow } from "../hub/questions.ts";
import { Report, cellWidth, fit, terminalText, type Span } from "./console-state.ts";

const EVIDENCE_WIDTH = 150;
const lines = (text: string): Span[][] => text.split("\n").map(line => [{ text: line }]);

export function renderAskAnswer(view: AskResult & { saved?: string }, columns?: number, _now = Date.now(), ascii = false): Span[][] {
  const report = new Report(columns, ascii).titled("ahub", "Ask").section("Answer")
    .append(lines(terminalText(view.answer ?? `(${view.note})`)));
  // Evidence alone must not look like an answer when the search found nothing.
  if (view.evidence.length && (view.found || view.note)) {
    report.section("Evidence");
    for (const item of view.evidence) {
      const text = item.text.slice(0, EVIDENCE_WIDTH);
      report.append(lines(`  ${item.id.padEnd(12)} ${cellWidth(text) > EVIDENCE_WIDTH ? fit(text, EVIDENCE_WIDTH) : text}`));
    }
  }
  if (view.pii) report.section("Privacy").append(lines("(PII is involved: shown here only, not saved anywhere)"));
  if (view.saved) report.section("Saved").append(lines(view.saved));
  return report.lines();
}

export function renderQuestions(rows: readonly Pick<QuestionRow, "set" | "peer" | "private" | "questions">[], columns?: number, _now = Date.now(), ascii = false): Span[][] {
  const report = new Report(columns, ascii);
  if (!rows.length) return report.append(lines("no open questions")).lines();
  report.titled("ahub", "Questions");
  for (const row of rows) {
    report.section(`${row.set}  ${row.peer} asks${row.private ? " (private)" : ""}`);
    for (const question of row.questions) {
      report.append(lines(`  ${question.id}: ${terminalText(String(question.prompt))}${question.multi ? "  (choose any)" : ""}${question.allowOther ? "  (or --other <text>)" : ""}`));
      for (const option of question.options)
        report.append(lines(`    ${option.id}  ${terminalText(String(option.label))}${option.description ? `  - ${terminalText(String(option.description))}` : ""}`));
    }
    report.next(`ahub answer ${row.set} ${row.questions.map(question => `${question.id}=${question.options[0]?.id ?? "<option>"}`).join(" ")}`);
  }
  return report.lines();
}

type Receipt =
  | { kind: "answer"; set: string; actor?: string }
  | { kind: "read"; id: string }
  | { kind: "read-all"; marked: number }
  | { kind: "unread-last"; unread: number };

export function renderAnswerReceipt(view: Receipt): Span[][] {
  const report = new Report();
  switch (view.kind) {
    case "answer": return report.append(lines(`answered ${view.set}${view.actor === undefined ? "" : `; answered by ${terminalText(view.actor)} on the person's instruction`}`)).lines();
    case "read": return report.append(lines(`marked ${view.id} read`)).lines();
    case "read-all": return report.append(lines(`marked ${view.marked} ${view.marked === 1 ? "result" : "results"} read`)).lines();
    case "unread-last": return report.append(lines(`marked ${view.unread} unread again`)).lines();
  }
}

interface ResultRow { id: string; read: boolean; title: string; settledAt: number; ms: number }
export function renderResults(view: { rows: readonly ResultRow[]; unread: boolean; more: number }): Span[][] {
  const report = new Report();
  if (!view.rows.length) return report.append(lines(view.unread ? "no unread results" : "no results")).lines();
  // Keep exactly one line per result, including the unread prefix used by terminal readers.
  for (const row of view.rows) {
    const time = new Date(Number(row.settledAt)).toISOString().replace("T", " ").slice(0, 16);
    report.append(lines(`${row.read ? " " : "*"} ${row.id}  ${terminalText(String(row.title))}  ${time}  ${Math.round(Number(row.ms) / 1000)}s${row.read ? "" : `  ahub results --read ${row.id}`}`));
  }
  if (view.more > 0) report.append(lines(`... and ${view.more} older unread; ahub results --read-all marks them all, or read the newest ones first`));
  return report.lines();
}
