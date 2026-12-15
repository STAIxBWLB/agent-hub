// #1280 AREV round 3: the shell write-target reader, kept out of action-class.ts so the classifier module stays under its
// 800-line structure budget. It reads the tokenizer's full parse (`parseCommands`), never the prefix `commands()` returns.
import { basename } from "node:path";
import { asRecord as object } from "../primitives.ts";
import { OPAQUE, SHELL_TOOLS, parseCommands, unwrapped, type Command } from "./action-class.ts";

/**
 * The write targets a shell call's redirects name, and every other word it runs: undefined when the call is not a shell, is unreadable, or
 * did not fully parse (a here-document, an unterminated quote) — unverified, never "no target". A wrapper's own string (`sh -c '...'`)
 * is read as classifyAction reads one. ponytail: past depth 2 it asks; teaching the tokenizer the unread forms is the upgrade path.
 */
export function shellCommandTargets(tool: string, args: unknown): { writes: string[]; words: string[] } | undefined {
  if (!SHELL_TOOLS.has(tool.toLowerCase())) return undefined;
  const input = object(args), raw = input?.command ?? input?.cmd;
  if (typeof raw !== "string") return undefined;
  const parsed = parseCommands(raw);
  if (!parsed?.complete) return undefined;
  const writes = new Set<string>(), words = new Set<string>();
  let unverified = false;
  const collect = (list: Command[], depth: number): void => {
    for (const command of list) {
      for (const target of command.writes ?? []) writes.add(target);
      for (const word of command.words) words.add(word);
      const shell = unwrapped(command.words), program = basename(shell.shift() ?? "");
      if (["sh", "bash", "zsh"].includes(program)) {
        const rest = [...shell];
        while (["--noprofile", "--norc"].includes(rest[0] ?? "")) rest.shift();
        // An option the shell takes no argument for (`-x`, `-e`, `-u`, `-i`, a cluster of them) is skipped and `-o name` takes one.
        let mode: string | undefined, unread = false;
        for (;;) {
          const next = rest[0];
          if (next === undefined) { unread = true; break; }
          if (next === "-o") { rest.shift(); if (rest.shift() === undefined) unread = true; continue; }
          if (!/^-[A-Za-z]+$/.test(next)) { unread = true; break; }   // `--posix`, a script file, an expansion
          if (next.includes("c")) { mode = rest.shift(); break; }
          rest.shift();
        }
        if (unread || mode === undefined) unverified = true;
        else {
          if (rest[0] === "--") rest.shift();
          const script = rest[0];
          // Past the depth the classifier reads, or with no string to read, the wrapper's targets are unknown rather than none.
          const inner = depth >= 2 || script === undefined ? undefined : parseCommands(script.replaceAll(OPAQUE, "$_"));
          if (!inner?.complete) unverified = true;
          else collect(inner.list, depth + 1);
        }
      }
      for (const group of command.nested ?? []) collect(group, depth);
    }
  };
  collect(parsed.list, 0);
  return unverified ? undefined : { writes: [...writes], words: [...words] };
}
