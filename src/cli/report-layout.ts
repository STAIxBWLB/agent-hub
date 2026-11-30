import { Report as SharedReport, paint as sharedPaint, wrap as sharedWrap } from "@staix/cli-output";
import { PEER_PALETTE } from "../ui/peer-palette.ts";
import { sanitize } from "../hub/envelope.ts";
import { TONE_SGR, MARKERS, MARKER_COLUMN, cellWidth, markerCell, type MarkerName, type Role } from "./output-standard.ts";

/** Strip terminal controls before any daemon or child output reaches a terminal. Preserve printable Unicode. */
// Preserve the hub's control and header policy for non-Report output.
export function terminalText(value: unknown): string {
  return sanitize(String(value ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b[P_X^][\s\S]*?(?:\x1b\\|$)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[^\n]?/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""));
}
export type Tone = "info" | "strong" | "success" | "attention" | "failure" | "muted" | "peerClaude" | "peerCodex" | "taskKeyword" | "number" | "issueRef" | "taskRef";
/** A report span names a semantic role (CLI output standard v1, docs/design/cli-output.md) or, for the console, a tone; a role wins. */
export interface Span { text: string; tone?: Tone; role?: Role }
export const PALETTE: Readonly<Record<Tone, string>> = Object.freeze({
  info: PEER_PALETTE.hub.ansi, strong: TONE_SGR.strong, success: PEER_PALETTE.local.ansi, attention: PEER_PALETTE.pi.ansi, failure: TONE_SGR.failure, muted: PEER_PALETTE.other.ansi,
  peerClaude: PEER_PALETTE.claude.ansi, peerCodex: PEER_PALETTE.codex.ansi,
  taskKeyword: PEER_PALETTE.kimi.ansi, number: TONE_SGR.number, issueRef: TONE_SGR.issueRef, taskRef: TONE_SGR.taskRef,
});
/** The console's tones onto roles. A tone that is not here names an identity (a peer, a task keyword, a reference), never a status. */
export const TONE_ROLE: Readonly<Partial<Record<Tone, Role>>> = Object.freeze({
  info: "accent", strong: "header", success: "success", attention: "warning", failure: "error", muted: "hint", number: "value",
});
export function paint(line: Span[], color: boolean): string {
  return sharedPaint(line.map(({ tone, ...span }) => ({ ...span, text: terminalText(span.text), ...(tone ? { style: tone } : {}) })), color, PALETTE);
}

/**
 * The layout grammar of standard v1 as one builder, so every report has the same header, section, key/value row, bullet row, next step
 * and summary line. Blank lines follow the standard: exactly one before each section, none after it, never two in a row, none at the
 * end. Lines are Span arrays; `paint(line, color)` prints them. The builder never colors by itself: it names roles.
 */
// Shared Report supplies matching primitives; layout uses shared wrapping with the legacy fallback below.
export class Report {
  private readonly out: Span[][] = [];
  /** `columns` undefined means no wrap width: standard v1 wraps on a pipe only when COLUMNS is set, so a script reading `ahub doctor | grep` gets whole lines. */
  constructor(readonly columns: number | undefined = undefined, readonly ascii = false) {}
  /** The text as lines at most `room` cells wide, or as one line per source line when there is no wrap width. */
  private fit(text: string, room: number): string[] {
    return this.columns === undefined ? terminalText(text).split("\n").map(line => line.replace(/\t/g, " ")) : wrap(text, Math.max(10, room), 0);
  }
  private push(line: Span[]) { this.out.push(line); }
  /** ` <tool> <Report>` in `header`, then one line of context in `hint` on the same line. At most one per report. */
  header(tool: string, name: string, context?: string): this {
    this.out.push(...new SharedReport(this.columns, this.ascii).header(tool, name, context).lines());
    return this;
  }
  /**
   * #1654 AC3: the one header-fit rule. The header line does not wrap, so a name that fits the terminal stays in it and a longer
   * one moves to a wrapped line under a short header. `context` follows the name after two spaces in `hint`; with `inline` it
   * joins the name by one space (`Merge queue owner/repo`) and moves in `value`. A name too wide for any header keeps its first
   * word there and repeats in full on the wrapped line. No wrap width means no moving.
   */
  titled(tool: string, name: string, context?: string, inline = false): this {
    const fits = (text: string) => this.columns === undefined || cellWidth(` ${tool} ${text}`) <= this.columns;
    const joined = !context ? name : inline ? `${name} ${context}` : `${name}  ${context}`;
    if (fits(joined)) return inline && context ? this.header(tool, joined) : this.header(tool, name, context || undefined);
    if (context && fits(name)) return this.header(tool, name).note(context, inline ? "value" : "hint");
    return this.header(tool, name.split(" ")[0]!).note(joined, "value");
  }
  /** One blank line, then `▸ <Name>` (ASCII `> <Name>`) in `section`, with an optional count in `hint`. */
  section(name: string, count?: string): this {
    if (this.out.length && this.out.at(-1)!.length) this.push([]);
    this.out.push(...new SharedReport(this.columns, this.ascii).section(name, count).lines());
    return this;
  }
  /**
   * Key/value rows of one section: two-space indent, `Key:` padded to the widest key, two spaces, value. A key wider than 28 cells
   * puts its value on the next line at a four-space indent. An empty value is `(unset)` in `hint`.
   */
  kv(rows: readonly (readonly [string, unknown])[], indent = 2, options: { colon?: boolean } = {}): this {
    const suffix = options.colon === false ? "" : ":";
    const keys = rows.map(([key]) => cellWidth(`${terminalText(key)}${suffix}`));
    const pad = Math.max(0, ...keys.filter(width => width <= 28));
    for (const [index, [key, raw]] of rows.entries()) {
      const label = `${terminalText(key)}${suffix}`, text = terminalText(raw ?? "").trim();
      const value = (line: string): Span => text ? { text: line, role: "value" } : { text: "(unset)", role: "hint" };
      const lead = " ".repeat(indent);
      // a terminal too narrow to leave 10 cells beside the label stacks the value under its key, like a key wider than 28
      // stacked when fewer than 10 cells remain beside the label, or when the value's longest word does not fit there
      const longest = Math.max(0, ...text.split(/\s+/).map(word => cellWidth(word)));
      const narrow = keys[index]! <= 28 && this.columns !== undefined && (indent + pad + 2 + 10 > this.columns || longest > this.columns - indent - pad - 2 && longest <= this.columns - indent);
      if (keys[index]! > 28 || narrow) {
        // a terminal too narrow for the label column keeps the value at the key's own indent, so a long word is not broken by the hang
        const hang = narrow ? 0 : 2;
        this.push([{ text: `${lead}${label}`, role: "key" }]);
        for (const line of text ? this.fit(text, (this.columns ?? 0) - indent - hang) : [""]) this.push([{ text: `${lead}${" ".repeat(hang)}` }, value(line)]);
        continue;
      }
      const gap = " ".repeat(pad - keys[index]! + 2), room = (this.columns ?? 0) - indent - pad - 2;
      const lines = text ? this.fit(text, room) : [""];
      this.push([{ text: lead }, { text: label, role: "key" }, { text: gap }, value(lines[0]!)]);
      for (const line of lines.slice(1)) this.push([{ text: " ".repeat(indent + pad + 2) }, value(line)]);
    }
    return this;
  }
  /** `  <marker> <text>`; a nested detail line uses four spaces. The text carries the state word, so meaning survives without color. */
  bullet(name: MarkerName, text: string, nested = false): this {
    const indent = nested ? "    " : "  ", lead = indent.length + MARKER_COLUMN + 1;
    const lines = this.fit(text, (this.columns ?? 0) - lead);
    this.push([{ text: indent }, { text: markerCell(name, this.ascii), role: MARKERS[name].role }, { text: " " }, { text: lines[0]! }]);
    for (const line of lines.slice(1)) this.push([{ text: " ".repeat(lead) + line }]);
    return this;
  }
  /** Lines another renderer built (a table), placed as they are. A section's blank line is still added by `section()`. */
  append(lines: readonly Span[][]): this { for (const line of lines) this.push([...line]); return this; }
  /** A free line in one role, indented two cells (a pointer to more detail, a note). */
  note(text: string, role: Role = "hint"): this {
    for (const line of this.fit(text, (this.columns ?? 0) - 2)) this.push([{ text: "  " }, { text: line, role }]);
    return this;
  }
  /** `    →  <command>` in `accent`: complete and copyable, never shortened. */
  next(command: string): this {
    this.out.push(...new SharedReport(this.columns, this.ascii, { sanitize: terminalText, sanitizeFirst: true, wrapNext: false }).next(command).lines());
    return this;
  }
  /** The last line of a check command: `✗ 2 failed  ⚠ 3 warnings  ✓ 18 ok`, zero counts omitted, unknowns as `? 2 unknown`. */
  summary(counts: { failed?: number; warnings?: number; unknown?: number; ok?: number }): this {
    const lines = new SharedReport(this.columns, this.ascii).summary(counts).lines();
    if (lines.length) { if (this.out.length) this.push([]); this.out.push(...lines); }
    return this;
  }
  lines(): Span[][] { return this.out.map(line => line.map(item => ({ ...item }))); }
  /** The report as text: one painted string per line, no trailing blank line. */
  render(color: boolean): string[] { return this.out.map(line => paint(line, color)); }
}

/**
 * A source line keeps its indent and its continuations hang `hang` columns deeper, both capped at half the width, so
 * below that cap wrapped untrusted text never starts where its source line, or a hub line at that indent, starts. Breaks fall
 * at whitespace, which they drop; only a word longer than a whole line is split. A tab counts as one space.
 * Lines come out sanitized: a width counts the `> ` that sanitize() puts before a line starting like a hub header.
 */
export function wrap(value: unknown, columns: number, hang = 4): string[] {
  // A bare chunk ending in "--- from" becomes a header marker when table padding follows it.
  const quoteChunk = (chunk: string) => sanitize(chunk + " ").slice(0, -1);
  // Code-point splitting keeps legacy output for every width, including the non-positive ones.
  return sharedWrap(terminalText(value), columns, hang, quoteChunk, false, "codepoint");
}
