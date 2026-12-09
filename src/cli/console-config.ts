/**
 * #689: the console's structural config form (Settings panel, key `c`). A pure reducer: it collects answers, builds the one request the
 * hub validates (`config_edit_preview`, then `config_edit_apply`) and never judges a value itself. The loaders' reasons come back from
 * the hub and are shown as they are. A tier 3 key is confirmed by typing its name, never by `y`.
 */
export interface ConfigEditBody { file: "config.local.json" | "sdlc.toml"; revision: string; set: { path: string[]; value: unknown }[] }
type ConfigFormKind = "instance" | "sdlc" | "other";
export interface ConfigForm {
  kind: ConfigFormKind; token: number;
  /** The instance ids the hub reports: an id in it changes leaf by leaf, a new id is added as one object. */
  known?: readonly string[];
  /** True until the person has chosen what to edit (1, 2 or 3). */
  choosing?: boolean;
  phase: "fields" | "preview" | "reason" | "confirm" | "typed";
  step: number; answers: string[]; text: string;
  edit?: ConfigEditBody; lines?: string[]; reason?: string;
  /** The key a tier 3 edit must be confirmed with, from the hub's preview. */
  typed?: string; warning?: string;
}
type ConfigFormEffect =
  | { type: "config_preview"; token: number; edit: ConfigEditBody }
  | { type: "config_write"; edit: ConfigEditBody; reason: string; confirm?: string };
interface ConfigFormStep { form?: ConfigForm; effect?: ConfigFormEffect; note?: string }

const FIELDS: Record<ConfigFormKind, readonly { name: string; ask: string }[]> = {
  instance: [
    { name: "id", ask: "instance id, <kind>-<name> (e.g. codex-review)" }, { name: "kind", ask: "kind (claude, codex, kimi, jcode, ...; empty for an instance that exists already)" },
    { name: "roles", ask: "roles, comma list (planner, implementer, verifier, reviewer; empty leaves it)" },
    { name: "start_mode", ask: "start_mode (headless; empty leaves it, clear removes it)" }, { name: "review_mode", ask: "review_mode (fresh; empty leaves it unset)" },
    { name: "worktree", ask: "worktree path (empty leaves it unset)" }, { name: "permission_mode", ask: "permission_mode (ask, ask-when-needed, never-ask; empty leaves it unset)" },
    { name: "readOnly", ask: "readOnly (true or false; empty leaves it unset)" },
  ],
  sdlc: [{ name: "mode", ask: "sdlc mode (off, advise, enforce; empty leaves it)" }, { name: "required_checks", ask: "required checks, comma list (empty leaves them)" }],
  other: [{ name: "path", ask: "key path, dot separated (e.g. review.pool)" }, { name: "json", ask: "JSON value (empty removes the key)" }],
};
const a1x = (text: string | undefined): text is string => !!text;
const list = (text: string): string[] => text.split(",").map(item => item.trim()).filter(Boolean);

/** `1` an instance, `2` the lifecycle, `3` another structural key; anything else opens nothing. */
// used-by: test/structural-config-console.test.ts
export function openConfigForm(choice: string, token: number, known: readonly string[] = []): ConfigForm | undefined {
  const kind = ({ "1": "instance", "2": "sdlc", "3": "other" } as const)[choice as "1"];
  return kind ? { kind, token, phase: "fields", step: 0, answers: [], text: "", ...(known.length ? { known } : {}) } : undefined;
}

export function configFormPrompt(form: ConfigForm): string {
  if (form.choosing) return "edit: 1 instance  2 sdlc lifecycle  3 another key  Esc cancel";
  if (form.phase === "fields") return `${FIELDS[form.kind][form.step]!.ask}: ${form.text}`;
  if (form.phase === "preview") return "checking the change with the hub's loaders; Esc cancels";
  if (form.phase === "reason") return `reason: ${form.text}`;
  if (form.phase === "typed") return `${form.warning ?? "this runs code with the daemon's rights"}; type ${form.typed} to confirm: ${form.text}`;
  return `write ${form.edit?.file} (${form.reason})? y/N`;
}

/** The request the answers describe, or the first reason they cannot. */
function build(form: ConfigForm, revisions: Record<string, string>): { edit: ConfigEditBody } | { note: string } {
  const [a0 = "", a1 = ""] = form.answers;
  if (form.kind === "instance") {
    const names = ["kind", "roles", "start_mode", "review_mode", "worktree", "permission_mode", "readOnly"] as const;
    const typed = names.flatMap((name, index) => a1x(form.answers[index + 1]) ? [[name, form.answers[index + 1]!] as const] : []);
    const ro = typed.find(([name]) => name === "readOnly");
    if (ro && !["true", "false", "clear"].includes(ro[1])) return { note: "readOnly is true or false (or clear)" };
    const convert = (name: string, text: string): unknown => name === "roles" ? list(text) : name === "readOnly" ? text === "true" : text;
    const file = revisions["config.local.json"] ?? "absent";
    if (form.known?.includes(a0)) {
      // An existing instance changes leaf by leaf: a blank field keeps its value, and a tier 3 field it holds is never part of the request.
      if (!typed.length) return { note: "type a field to change, or clear to remove one" };
      return { edit: { file: "config.local.json", revision: file, set: typed.map(([name, text]) => ({ path: ["instances", a0, name], value: text === "clear" ? null : convert(name, text) })) } };
    }
    if (!a1) return { note: "the kind is required for a new instance" };
    const value: Record<string, unknown> = {};
    for (const [name, text] of typed) if (text !== "clear") value[name] = convert(name, text);
    return { edit: { file: "config.local.json", revision: file, set: [{ path: ["instances", a0], value }] } };
  }
  if (form.kind === "sdlc") {
    const set: ConfigEditBody["set"] = [];
    if (a0) set.push({ path: ["mode"], value: a0 });
    if (a1) set.push({ path: ["required_checks"], value: list(a1) });
    if (!set.length) return { note: "give a mode or the required checks" };
    return { edit: { file: "sdlc.toml", revision: revisions["sdlc.toml"] ?? "absent", set } };
  }
  let value: unknown = null;
  if (a1.trim()) { try { value = JSON.parse(a1); } catch { return { note: "the value is not valid JSON (strings need their quotes)" }; } }
  return { edit: { file: "config.local.json", revision: revisions["config.local.json"] ?? "absent", set: [{ path: a0.split("."), value }] } };
}

/** One key. A chunk longer than one key is pasted text: it is text in a text phase and never an answer to y/N. */
export function reduceConfigForm(form: ConfigForm, key: string, revisions: Record<string, string>): ConfigFormStep {
  if (key === "\x1b") return { form: undefined };
  if (form.choosing) {
    const chosen = key.length === 1 ? openConfigForm(key, form.token, form.known) : undefined;
    return { form: chosen ?? form };
  }
  if (form.phase === "preview") return { form };
  if (form.phase === "confirm") {
    if (key === "n") return { form: undefined };
    if (key !== "y") return { form };
    return { form: undefined, effect: { type: "config_write", edit: form.edit!, reason: form.reason! } };
  }
  const text = (current: ConfigForm): ConfigFormStep => {
    if (key === "\x7f" || key === "\b") return { form: { ...current, text: Array.from(current.text).slice(0, -1).join("") } };
    if (key === "\x15") return { form: { ...current, text: "" } };
    if (key.startsWith("\x1b") || key === "\r" || key === "\n") return { form: current };
    return { form: { ...current, text: (current.text + key.replace(/[\x00-\x1f\x7f]/g, "")).slice(0, 4000) } };
  };
  if (key !== "\r" && key !== "\n") return text(form);
  const answer = form.text.trim();
  if (form.phase === "reason") {
    if (!answer || Buffer.byteLength(answer) > 400) return { form, note: "give a reason from 1 to 400 UTF-8 bytes" };
    return { form: { ...form, reason: answer, text: "", phase: form.typed ? "typed" : "confirm" } };
  }
  if (form.phase === "typed") {
    if (answer !== form.typed) return { form, note: `type exactly ${form.typed}` };
    return { form: undefined, effect: { type: "config_write", edit: form.edit!, reason: form.reason!, confirm: form.typed } };
  }
  // phase "fields"
  if (form.kind === "instance" && form.step === 0 && !answer) return { form, note: "an instance id is required" };
  if (form.kind === "other" && form.step === 0 && (!answer || answer.startsWith(".") || answer.endsWith(".") || answer.includes(".."))) return { form, note: "give a key path such as review.pool" };
  const answers = [...form.answers, answer];
  if (form.step + 1 < FIELDS[form.kind].length) return { form: { ...form, answers, step: form.step + 1, text: "" } };
  const built = build({ ...form, answers }, revisions);
  if ("note" in built) return { form: { ...form, answers: answers.slice(0, -1), text: answer }, note: built.note };
  return { form: { ...form, answers, text: "", phase: "preview", edit: built.edit }, effect: { type: "config_preview", token: form.token, edit: built.edit } };
}
