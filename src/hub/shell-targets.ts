// #1280: the shell write-target reader, kept out of action-class.ts for its 800-line structure budget. It reads the tokenizer's full
// parse (`parseCommands`) and the classifier's own cwd step (`stepCwd`), so every target is judged under the directory its line reached.
import { basename, isAbsolute, sep } from "node:path";
import { asRecord as object } from "../primitives.ts";
import { OPAQUE, SHELL_TOOLS, parseCommands, stepCwd, unwrapped, type Command } from "./action-class.ts";

/** A target and the cwd candidates of the command that names it: an empty string is a directory the line could not settle. */
export type ShellTarget = { target: string; cwds: string[] };

/** Keep links and parent segments in lookup order until the native path policy can check both spellings. */
export function nativePath(base: string, target: string): string {
  return isAbsolute(target) ? target : `${base}${sep}${target}`;
}

/** A program-level directory switch: the line's files move where the shell's own cwd does not. */
const DIRECTORY_SWITCHES = new Set(["-C", "--chdir", "--directory", "--git-dir", "--work-tree"]);
/** An attached directory switch in any short cluster (`-Csub`, `-xCsub`, `--git-dir=...`): the checker cannot tell its operand from a word. */
const ATTACHED_DIRECTORY_SWITCH = /^-[A-Za-z]*C.+/;
/** Glob and expansion syntax: the shell expands it before the program runs, so the word the checker sees is not the path that is written. */
const UNSAFE_WORD = /[*?[\]{}~$`]/;
/**
 * ponytail: recurse only into sh, bash and zsh. Ask for the listed runners and find actions, deno eval, and
 * -c/-e/-E/-p or --command/--eval/--print even on unfamiliar programs. This can ask for unrelated flags.
 * Script filenames get path checks, contents and other interpreter syntax remain opaque. Add tested command
 * shapes here to distinguish more literal options from inline programs.
 */
const RUNNERS = new Set(["builtin", "eval", "exec", "source", ".", "xargs"]);
const FIND_RUNNERS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const SHELLS = new Set(["sh", "bash", "zsh"]);
// These programs take literal options such as mkdir -p, wc -c or grep -e. Their words still get path checks.
const LITERAL_OPTION_PROGRAMS = new Set(["cat", "cp", "echo", "grep", "head", "ls", "mkdir", "mv", "printf", "tail", "tee", "wc"]);

function unreadRunner(program: string, args: string[]): boolean {
  if (RUNNERS.has(program)) return true;
  if (program === "find") return args.some(word => FIND_RUNNERS.has(word));
  if (SHELLS.has(program) || LITERAL_OPTION_PROGRAMS.has(program)) return false;
  if (program === "deno" && args.includes("eval")) return true;
  // Match the switch even for an unfamiliar interpreter. Short options may be clustered or attached to the source.
  return args.some(word => /^-(?:[a-zA-Z]*[ceEp]|-(?:command|eval|print)(?:=|$))/.test(word));
}

// The policy checks whole words as paths. A utility can instead open just the value of an operand
// (of=path, --file=path, -opath). Ask for ambiguous short clusters too, including on peeled wrappers.
function unreadOperand(word: string, program: string): boolean {
  if (word.includes("=")) return true;
  if (!/^-[^-].+/.test(word)) return false;
  if (program === "ls" && /^-[al]+$/.test(word)) return false;
  return !(SHELLS.has(program) && /^-[A-Za-z]+$/.test(word));
}

function searchesCdPath(program: string, args: string[]): boolean {
  if (program !== "cd" || !process.env.CDPATH) return false;
  const target = args[0] === "--" ? args[1] : args[0];
  return !!target && !isAbsolute(target) && !/^\.\.?(?:\/|$)/.test(target);
}

/**
 * The write targets a shell call's redirects name, and every other word it runs, each with the cwds it runs under: undefined when the
 * call is not a shell, is unreadable, or holds one form the checker does not fully understand — unverified, never "no target". A
 * wrapper's own string (`sh -c '...'`) and a substitution start from the cwd of the command that holds them, and their `cd` does not
 * flow back out, as in `sequence()`/`classify()`.
 * ponytail: a wrapper past depth 2, a substitution past the tokenizer's fourth level, a here-document and a program-level directory
 * switch all come back undefined, which the policy turns into one force_ask; learning each form's operand is the upgrade path.
 */
export function shellCommandTargets(tool: string, args: unknown, startCwd: string[] = [""]): { writes: ShellTarget[]; words: ShellTarget[]; inputs: ShellTarget[] } | undefined {
  if (!SHELL_TOOLS.has(tool.toLowerCase())) return undefined;
  const input = object(args), raw = input?.command ?? input?.cmd;
  if (typeof raw !== "string") return undefined;
  // A supplied native cwd can be rejected upstream. Never judge a relative write from a fallback directory.
  const location = input?.cwd ?? input?.workdir;
  if (location !== undefined && (typeof location !== "string" || !isAbsolute(location) || !startCwd.includes(location))) return undefined;
  // The tokenizer cannot distinguish a read-write redirect (`<>`) from an input redirect or model process substitution.
  if (/<>|[<>]\(/.test(raw)) return undefined;
  const parsed = parseCommands(raw, 0, true);
  if (!parsed?.complete) return undefined;
  const inputs: ShellTarget[] = [];
  const writes: ShellTarget[] = [], words: ShellTarget[] = [], writeKeys = new Set<string>(), wordKeys = new Set<string>();
  let unverified = false;
  const add = (into: ShellTarget[], keys: Set<string>, target: string, cwds: string[]) => {
    const key = `${cwds.join("\u0000")}\u0001${target}`;
    if (keys.has(key)) return;
    keys.add(key);
    into.push({ target, cwds });
  };
  const unread = (word: string): boolean => word.includes(OPAQUE) || UNSAFE_WORD.test(word) || ATTACHED_DIRECTORY_SWITCH.test(word) || DIRECTORY_SWITCHES.has(word) || [...DIRECTORY_SWITCHES].some(flag => flag.startsWith("--") && word.startsWith(`${flag}=`));
  const collect = (list: Command[], depth: number, initial: string[]): void => {
    const cwd = new Set(initial);
    for (const command of list) {
      const cwds = [...cwd];
      for (const target of command.writes ?? []) add(writes, writeKeys, target, cwds);
      for (const target of command.inputs ?? []) {
        if (unread(target)) unverified = true;
        inputs.push({ target, cwds });
      }
      for (const word of command.words) add(words, wordKeys, word, cwds);
      // stepCwd models a literal cd. A search path changes its destination even when the operand is literal.
      if (command.words.some(word => /^CDPATH\+?=/.test(word))) unverified = true;
      const shell = unwrapped(command.words);
      // An unreadable wrapper or an opaque runner stripped by unwrapped (exec, xargs) also needs confirmation.
      if (shell.length !== command.words.length) {
        const prefix = command.words.slice(0, command.words.length - shell.length);
        if (!shell.length || prefix.some(word => RUNNERS.has(basename(word)) || (word.startsWith("-") && unreadOperand(word, "")))) unverified = true;
      }
      const program = basename(shell.shift() ?? "");
      if (searchesCdPath(program, shell) || shell.some(word => unreadOperand(word, program))) unverified = true;
      // A runner, an unread word, or an unread redirect form: the line holds a part the checker does not understand.
      if (command.words.some(unread) || (command.writes ?? []).some(unread) || unreadRunner(program, shell)) unverified = true;
      if (SHELLS.has(program)) {
        const rest = [...shell];
        while (["--noprofile", "--norc"].includes(rest[0] ?? "")) rest.shift();
        // An option the shell takes no argument for (`-x`, `-e`, `-u`, `-i`, a cluster of them) is skipped and `-o name` takes one.
        let mode: string | undefined, stopped = false;
        for (;;) {
          const next = rest[0];
          if (next === undefined) { stopped = true; break; }
          if (next === "-o") { rest.shift(); if (rest.shift() === undefined) stopped = true; continue; }
          if (!/^-[A-Za-z]+$/.test(next)) { stopped = true; break; }   // `--posix`, a script file, an expansion
          if (next.includes("c")) { mode = rest.shift(); break; }
          rest.shift();
        }
        if (stopped || mode === undefined) unverified = true;
        else {
          if (rest[0] === "--") rest.shift();
          const script = rest[0];
          const inner = depth >= 2 || script === undefined ? undefined : parseCommands(script.replaceAll(OPAQUE, "$_"), 0, true);
          if (!inner?.complete) unverified = true;
          else collect(inner.list, depth + 1, cwds);
        }
      }
      for (const group of command.nested ?? []) collect(group, depth, cwds);
      stepCwd(cwd, command, nativePath);
    }
  };
  collect(parsed.list, 0, startCwd);
  return unverified ? undefined : { writes, words, inputs };
}
