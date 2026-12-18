/**
 * #814 T2: split `--json`, `--full` and `--color=` from a command that also takes free text. A value flag's value is never a
 * presentation flag (`task cancel --reason --json` records the reason `--json`), and with `edges` only a leading or trailing run
 * counts, so a reason that mentions `--json` in the middle of a sentence keeps its words. A reason that ENDS in a bare
 * presentation flag loses it: the documented cost of accepting the flag after the reason.
 */
export function splitPresentation(argv: readonly string[], opts: { valueFlags?: readonly string[]; edges?: boolean } = {}): { operands: string[]; flags: string[] } {
  const isFlag = (arg: string) => arg === "--json" || arg === "--full" || arg === "--ascii" || arg.startsWith("--color=");
  const operands: string[] = [], flags: string[] = [], value = new Set(opts.valueFlags ?? []);
  let lead = true;
  const middle: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (value.has(arg)) { (opts.edges ? middle : operands).push(arg); if (i + 1 < argv.length) (opts.edges ? middle : operands).push(argv[++i]!); lead = false; continue; }
    if (!isFlag(arg)) { (opts.edges ? middle : operands).push(arg); lead = false; continue; }
    if (!opts.edges || lead) flags.push(arg); else middle.push(arg);
  }
  if (!opts.edges) return { operands, flags };
  // a trailing run of presentation flags moves out of the middle; anything earlier stays operand text
  let end = middle.length;
  const trailing: string[] = [];
  while (end > 0 && isFlag(middle[end - 1]!) && !value.has(middle[end - 2] ?? "")) trailing.unshift(middle[--end]!);
  return { operands: middle.slice(0, end), flags: [...flags, ...trailing] };
}
