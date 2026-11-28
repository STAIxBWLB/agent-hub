import { expect, test } from "bun:test";
import { cellWidth, paint, type Span } from "../src/cli/console-state.ts";
import { renderAnswerReceipt, renderAskAnswer, renderQuestions, renderResults } from "../src/cli/answer-output.ts";

const text = (lines: Span[][]) => lines.map(line => paint(line, false)).join("\n");

test("ask prints sanitized answer, capped evidence, and the complete PII notice", () => {
  const shown = text(renderAskAnswer({ found: true, pii: true, answer: "\x1b[31mPrivate answer\x1b[0m",
    evidence: [{ id: "task #7", kind: "task", text: "A private evidence snippet" },
      { id: "task #8", kind: "task", text: "한글".repeat(100) }] }, 24, 0, true));
  expect(shown).toContain(" ahub Ask\n\n> Answer\nPrivate answer");
  expect(shown).toContain("\n> Evidence\n  task #7      A private evidence snippet");
  const snippet = shown.split("\n").find(line => line.includes("task #8"))!.slice("  task #8      ".length);
  expect(cellWidth(snippet)).toBeLessThanOrEqual(150);
  expect(shown).toContain("(PII is involved: shown here only, not saved anywhere)");
  expect(shown).not.toContain("\x1b");
  expect(text(renderAskAnswer({ found: false, pii: false, note: "no answer", evidence: [] }))).toContain("(no answer)");
});

test("question reports keep private and multiple-choice labels and a one-line command", () => {
  const options = [{ id: "a", label: "\x1b[31mAlpha\x1b[0m", description: "First option" }, { id: "b", label: "Beta" }];
  const shown = text(renderQuestions([{ set: "q-set", peer: "codex", private: true, questions: [
    { id: "pick", prompt: "Choose", options, multi: true, allowOther: true },
    { id: "extra", prompt: "More", options },
  ] }], 24, 0, true));
  expect(shown).toContain("> q-set  codex asks (private)");
  expect(shown).toContain("pick: Choose  (choose any)  (or --other <text>)");
  expect(shown).toContain("a  Alpha  - First option");
  expect(shown).toContain("b  Beta");
  expect(shown).not.toContain("\x1b");
  expect(shown.split("\n").at(-1)).toContain("ahub answer q-set pick=a extra=a");
});

test("question and result empty states and reply receipts remain single lines", () => {
  expect(text(renderQuestions([]))).toBe("no open questions");
  expect(text(renderResults({ rows: [], unread: false, more: 0 }))).toBe("no results");
  expect(text(renderResults({ rows: [], unread: true, more: 0 }))).toBe("no unread results");
  expect(text(renderAnswerReceipt({ kind: "answer", set: "q-set" }))).toBe("answered q-set");
  expect(text(renderAnswerReceipt({ kind: "read-all", marked: 2 }))).toBe("marked 2 results read");
});

test("result rows preserve unread marks, titles, timestamps and the older-unread continuation", () => {
  const shown = text(renderResults({ unread: false, more: 9, rows: [
    { id: "cmp-a", title: "\x1b[31mNew result\x1b[0m", read: false, settledAt: 0, ms: 3000 },
    { id: "cmp-b", title: "Old result", read: true, settledAt: 0, ms: 1000 },
  ] }));
  expect(shown.split("\n")).toEqual([
    "* cmp-a  New result  1970-01-01 00:00  3s  ahub results --read cmp-a",
    "  cmp-b  Old result  1970-01-01 00:00  1s",
    "... and 9 older unread; ahub results --read-all marks them all, or read the newest ones first",
  ]);
});
