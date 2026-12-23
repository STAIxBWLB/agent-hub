import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { findSymbol, parseSource } from "../scripts/lib/ts-ast.ts";
import { classifyPeerCommand, cliCommandLabel, detectCliIdentity, liveTestRefusal, peerCommandRefusal, peerPreviewAlternative, type PeerCommandAccess } from "../src/cli/identity.ts";
import { operationalRequestLabel } from "../src/hub/operational-authority.ts";
import { HELP, helpCommands } from "../src/cli/help.ts";

test("plain terminals keep console identity and native markers select tools identity", () => {
  expect(detectCliIdentity({})).toEqual({ role: "console" });
  for (const peer of ["claude", "codex", "kimi", "pi", "local"]) expect(detectCliIdentity({ AGENTHUB_PEER_ID: peer })).toEqual({ role: "tools", peer });
  expect(detectCliIdentity({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "session-1" })).toEqual({ role: "tools", peer: "claude" });
  expect(detectCliIdentity({ CODEX_THREAD_ID: "thread-1" })).toEqual({ role: "tools", peer: "codex" });
  expect(detectCliIdentity({ AGENTHUB_PEER_ID: "codex", CODEX_THREAD_ID: "thread-1" })).toEqual({ role: "tools", peer: "codex" });
});

test("malformed and conflicting native identity never falls back to the person", () => {
  for (const env of [
    { AGENTHUB_PEER_ID: "" }, { AGENTHUB_PEER_ID: "user" }, { AGENTHUB_PEER_ID: "hub" }, { AGENTHUB_PEER_ID: "digest" }, { AGENTHUB_PEER_ID: "x".repeat(33) }, { AGENTHUB_PEER_ID: "codex\n" },
    { CLAUDECODE: "" }, { CLAUDECODE: "0" }, { CODEX_THREAD_ID: "" }, { CODEX_THREAD_ID: "thread with spaces" },
    { CLAUDE_CODE_SESSION_ID: "session-1" }, { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "" },
    { CLAUDECODE: "1", CODEX_THREAD_ID: "thread-1" }, { AGENTHUB_PEER_ID: "kimi", CODEX_THREAD_ID: "thread-1" },
    { AGENTHUB_PEER_ID: "codex", CLAUDECODE: "1" },
  ]) expect(detectCliIdentity(env).role).toBe("invalid");
});

test("agent command classification refuses all human authority and keeps ordinary tools", () => {
  for (const command of ["permit", "kill", "down", "recovery-run", "up", "ask", "console", "ui", "tail", "undo", "unknown"]) expect(classifyPeerCommand(command, [])).toBe("console");
  // #812 moved bare recovery's screen forms and the dry-run previews to Allowed; these bare forms stay console.
  for (const command of ["queue", "recovery", "upgrade", "restart"]) expect(classifyPeerCommand(command, [])).toBe("console");
  for (const sub of ["resume", "set", "execution"]) expect(classifyPeerCommand("budget", [sub])).toBe("console");
  // #812 T1b: queue list is public; held bodies and writes remain conductor-only.
  expect(classifyPeerCommand("queue", ["list"])).toBe("allowed");
  for (const sub of ["show", "resolve", "discard"]) expect(classifyPeerCommand("queue", [sub])).toBe("conductor");
  for (const command of ["say", "status", "board", "report", "turns", "review", "remember", "help", "version", "facts", "check-path"]) expect(classifyPeerCommand(command, [])).toBe("allowed");
  // #2336: compiling the hook writes only a cache of this install's own code under the hub home, so an agent shell (the conductor after an upgrade) may run it.
  expect(classifyPeerCommand("check-path", ["--compile"])).toBe("allowed");
  expect(classifyPeerCommand("task", ["propose"])).toBe("allowed");
  expect(classifyPeerCommand("task", ["show"])).toBe("allowed");
  expect(classifyPeerCommand("task", ["unassign", "123"])).toBe("conductor");
  expect(classifyPeerCommand("route", ["explain"])).toBe("allowed");
  expect(classifyPeerCommand("budget", [])).toBe("allowed");
  expect(classifyPeerCommand("say", ["--as-user", "hello"])).toBe("console");
  expect(classifyPeerCommand("status", ["--as-user=true"])).toBe("console");
});

test("starts, holds and assignment require daemon conductor authority, never an environment flag", () => {
  for (const command of ["claude", "codex", "kimi", "pi", "local", "pause", "resume"]) expect(classifyPeerCommand(command, [])).toBe("conductor");
  for (const sub of ["assign", "escalate"]) expect(classifyPeerCommand("task", [sub])).toBe("conductor");
  expect(detectCliIdentity({ AGENTHUB_PEER_ID: "kimi", AGENTHUB_CONDUCTOR: "true" })).toEqual({ role: "tools", peer: "kimi" });
});

test("only exact restart, upgrade, recovery and unassign forms enter the conductor family", () => {
  const conductor: readonly [string, readonly string[]][] = [
    ["release", ["list"]],
    ["restart", ["--yes"]], ["restart", ["--yes", "--json"]],
    ["upgrade", ["--yes", "--to", "not-validated-here"]], ["upgrade", ["--to", "0.18.1", "--yes", "--json"]],
    ["recovery", ["resume"]], ["recovery", ["resume", "op-1"]], ["recovery", ["--json", "abort", "op-1"]],
    ["task", ["unassign", "123"]], ["task", ["unassign", "123", "--role", "reviewer"]],
    // Only the two handoff effects require conductor admission.
    ["task", ["handoff", "--sync"]],
    ["task", ["handoff", "--project", "/tmp/other", "A fixture card"]],
  ];
  for (const [command, args] of conductor) expect(classifyPeerCommand(command, args)).toBe("conductor");

  const refused: readonly [string, readonly string[]][] = [
    ["restart", []], ["restart", ["--dry-run", "--yes"]], ["restart", ["--yes", "--to", "0.18.1"]],
    ["upgrade", ["--yes"]], ["upgrade", ["--to", "0.18.1"]], ["upgrade", ["--yes", "--to", "0.18.1", "--dry-run"]],
    ["recovery", ["resume", "op-1", "extra"]], ["recovery", ["abort", "--reason", "text"]], ["recovery", ["dispose", "op-1"]],
    ["recovery-run", ["op-1"]],
    ["backlog", ["list"]], ["sdlc", ["costs"]], ["sdlc", ["metrics"]],
    ["task", ["handoff"]],
  ];
  for (const [command, args] of refused) expect(classifyPeerCommand(command, args)).toBe("console");
  for (const flags of [[], ["--json"]]) expect(classifyPeerCommand("task", ["handoff", "--list", ...flags])).toBe("allowed");
});

test("operational request audit labels are closed and never include operands", () => {
  for (const command of ["restart", "upgrade", "recovery resume", "recovery abort", "task unassign"]) {
    expect(operationalRequestLabel({ t: "conductor_operational", op: "authorize", command, id: "PRIVATE_ID_CANARY", reason: "PRIVATE_REASON_CANARY" })).toBe(command);
  }
  expect(operationalRequestLabel({ t: "task", op: "task_unassign", args: { id: "PRIVATE_ID_CANARY", role: "owner" } })).toBe("task unassign");
  // #2252: the handoff labels are fixed and carry no project path, title or detail.
  for (const [op, label] of [["hub_task_handoff", "task handoff"], ["hub_task_handoff_sync", "task handoff sync"]] as const)
    expect(operationalRequestLabel({ t: "task", op, args: { project: "/tmp/PRIVATE_PATH_CANARY", title: "PRIVATE_TITLE_CANARY" } })).toBe(label);
  // the read is not a conductor effect: it has no label and is never admitted, so it writes no agent_cli or conduct row (AREV 4 on PR #2286).
  expect(operationalRequestLabel({ t: "task", op: "hub_task_handoffs", args: {} })).toBeUndefined();
  expect(operationalRequestLabel({ t: "conductor_operational", op: "authorize", command: "recovery-run", id: "PRIVATE_ID_CANARY" })).toBe("unknown");
  expect(operationalRequestLabel({ t: "task", op: "task_cancel", args: { id: "PRIVATE_ID_CANARY" } })).toBeUndefined();
});

test("audit labels and human-action hints contain command names only", () => {
  expect(cliCommandLabel("say", ["private-text"])).toBe("say");
  expect(cliCommandLabel("stop", ["private-peer"])).toBe("stop");
  expect(cliCommandLabel("down", [])).toBe("down");
  for (const args of [[], ["pi", "--as-user"]]) expect(classifyPeerCommand("stop", args)).toBe("console");
  expect(classifyPeerCommand("stop", ["pi"])).toBe("conductor");
  expect(cliCommandLabel("task", ["private-text"])).toBe("task");
  expect(cliCommandLabel("task", ["assign", "42", "private-text"])).toBe("task assign");
  expect(cliCommandLabel("task", ["unassign", "42"])).toBe("task unassign");
  expect(cliCommandLabel("task", ["claim", "42", "1", "supported"])).toBe("task claim");   // #901: its own label, not the generic "task"
  expect(cliCommandLabel("malformed\ncommand", [])).toBe("unknown");
  expect(cliCommandLabel("permit\n", [])).toBe("unknown");
  expect(peerCommandRefusal("claude", "permit")).toContain("ahub console or a terminal");
});

 test("permission is human-only even with --as-user or conductor markers (#242)", () => {
  for (const args of [[], ["pi"], ["pi", "never-ask", "--yes"], ["pi", "never-ask", "--yes", "--as-user"]]) expect(classifyPeerCommand("permission", args)).toBe("console");
  expect(cliCommandLabel("permission", ["private-peer"])).toBe("permission");
});

test("roster mutation requires conductor authority while direct roster settings stay person-only (#812)", () => {
  // #494: roster reads use the public settings projection; roster mutations retain their existing gate.
  for (const args of [[], ["--json"]]) expect(classifyPeerCommand("roster", args)).toBe("allowed");
  for (const args of [["add", "kimi"], ["remove", "kimi", "--yes", "--now"]]) expect(classifyPeerCommand("roster", args)).toBe("conductor");
  for (const args of [["set", "roster.kimi", "true"], ["set", "roster.kimi", "false", "--yes"]]) expect(classifyPeerCommand("settings", args)).toBe("console");
});

test("structural config edits and their backups are human-only for an agent identity (#689)", () => {
  for (const args of [["edit", "config.local.json", "set", "review.pool", "[]"], ["edit", "sdlc.toml", "set", "mode", "\"off\"", "--yes"], ["edit", "config.local.json", "set", "instances.jcode-two.model", "\"m\"", "--as-user"], ["backups"], ["backups", "--json"]]) expect(classifyPeerCommand("settings", args)).toBe("console");
});


test("memory dedupe listing and apply are an agent form, audit-labeled without note text, and still not delegated by live-test (#380, #1522)", () => {
  for (const args of [["dedupe"], ["dedupe", "--json"], ["dedupe", "--apply"]]) {
    expect(classifyPeerCommand("memory", args)).toBe("allowed");
    expect(cliCommandLabel("memory", args)).toBe("memory dedupe");
    expect(liveTestRefusal("memory", args)).toBe(true);
  }
  expect(classifyPeerCommand("memory", ["dedupe", "--apply", "--as-user"])).toBe("console"); // the person's own flag keeps its meaning
});

test("explicit Pi history replacement is a person-only CLI command", () => {
  expect(classifyPeerCommand("pi", ["--replace-session", "--session-file", "preserved.jsonl"])).toBe("console");
});

test("#2247 Pi receipt listing, abandonment and replacement never delegate console authority", () => {
  for (const args of [["--abandon-receipts"], ["--abandon-receipts", "--confirm", "ab".repeat(32)],
    ["--session-file", "preserved.jsonl", "--replace-session"]]) {
    expect(classifyPeerCommand("pi", args)).toBe("console");
    expect(liveTestRefusal("pi", args)).toBe(true);
    expect(cliCommandLabel("pi", args)).toBe("pi");
  }
  expect(classifyPeerCommand("pi", ["--headless"])).toBe("conductor");
  expect(liveTestRefusal("pi", ["--headless"])).toBe(false);
});

test("AC6: console refusal explains inherited markers and bang commands (#434)", () => {
  const refusal = peerCommandRefusal("claude", "queue");
  expect(refusal).toContain("inherited agent markers");
  expect(refusal).toContain("! command");
  expect(refusal).toContain("separate terminal");
  expect(refusal).toContain("ahub console");
});


test("console refusal names only identity markers actually present, never their values (#434 follow-up)", () => {
  const markerOnly = peerCommandRefusal("codex", "queue", { CODEX_THREAD_ID: "private-thread-marker" });
  expect(markerOnly).toContain("CODEX_THREAD_ID");
  expect(markerOnly).not.toContain("CLAUDECODE");
  expect(markerOnly).not.toContain("AGENTHUB_PEER_ID");
  expect(markerOnly).not.toContain("private-thread-marker");
  const combined = peerCommandRefusal("claude", "queue", { CLAUDECODE: "1", AGENTHUB_PEER_ID: "private-peer-marker" });
  expect(combined).toContain("CLAUDECODE"); expect(combined).toContain("AGENTHUB_PEER_ID");
  expect(combined).not.toContain("CODEX_THREAD_ID"); expect(combined).not.toContain("private-peer-marker");
  const empty = peerCommandRefusal("claude", "queue", {});
  for (const marker of ["CLAUDECODE", "AGENTHUB_PEER_ID", "CODEX_THREAD_ID"]) expect(empty).not.toContain(marker);
});


test("release authorization admits only the conductor class while live-test still refuses and exact preflights remain reads", () => {
  expect(classifyPeerCommand("sdlc", ["authorize-release", "1.2.3"])).toBe("conductor");
  expect(classifyPeerCommand("sdlc", ["authorize-release", "1.2.3", "--json", "--color=never"])).toBe("conductor");
  expect(liveTestRefusal("sdlc", ["authorize-release", "1.2.3"])).toBe(true);
  for (const sub of ["release-guard", "release-guard-hook"]) expect(classifyPeerCommand("sdlc", [sub])).toBe("allowed");
  for (const sub of ["record", "plan-review", "release-assign"]) expect(classifyPeerCommand("sdlc", [sub])).toBe("conductor");   // #2248
  expect(classifyPeerCommand("sdlc", ["unknown"])).toBe("console");
  for (const sub of ["accept", "accept-departure"]) expect(classifyPeerCommand("sdlc", [sub])).toBe("conductor");   // #2248
  // #786: the guarded merge is the person's or the configured conductor's (the daemon checks the role); live-test never delegates it.
  expect(classifyPeerCommand("sdlc", ["merge", "1"])).toBe("conductor");
  // #2245: the dry run prints the same gates and writes nothing, so an agent shell may run it; `--yes` is an apply flag and stays conductor.
  expect(classifyPeerCommand("sdlc", ["merge", "1", "--dry-run"])).toBe("allowed");
  expect(classifyPeerCommand("sdlc", ["merge", "1", "--dry-run", "--yes"])).toBe("conductor");
  expect(liveTestRefusal("sdlc", ["merge", "1"])).toBe(true);
});

test("#2245: every inventoried preview form is allowed, its apply twin keeps its class, and the refusal names the preview it will accept", () => {
  // The printed line is shell text: shellArgument quotes only what a shell would split or expand, so the words are read the way a POSIX shell passes them (single quotes stripped, none of these values carry one).
  const shellWords = (line: string): string[] => (line.match(/'[^']*'|[^ ]+/g) ?? []).map(word => word.startsWith("'") ? word.slice(1, -1) : word);
  // The preview the apply form's refusal prints is built from the caller's own words, so following it never lands on a second refusal.
  for (const [command, args, preview] of [
    ["init", ["--yes", "--profile", "dev"], "ahub init --profile dev --dry-run"],
    ["settings", ["set", "research.enabled", "true", "--now"], "ahub settings set research.enabled true --preview"],
    ["settings", ["set", "roster.kimi", "false", "--now"], "ahub settings set roster.kimi false --preview"],
    ["settings", ["edit", "sdlc.toml", "set", "mode", "\"off\"", "--yes"], "ahub settings edit sdlc.toml set mode '\"off\"' --preview"],
    // A two-word reason stays one operand on the printed line, or following it would add operands the form refuses.
    ["settings", ["edit", "sdlc.toml", "set", "mode", "\"off\"", "--reason", "mode reset by review", "--yes"], "ahub settings edit sdlc.toml set mode '\"off\"' --reason 'mode reset by review' --preview"],
    ["sdlc", ["merge", "1", "--yes"], "ahub sdlc merge 1 --dry-run"],
    ["releases", ["prune", "--apply"], "ahub releases prune"],
    ["doctor", ["--orphans", "--kill", "--json"], "ahub doctor --orphans --json"],
    ["roadmap", ["import-github", "--apply"], "ahub roadmap import-github"],
  ] as [string, string[], string][]) {
    expect(peerPreviewAlternative(command, args)).toBe(preview);
    expect(classifyPeerCommand(command, args)).not.toBe("allowed"); // the applying form keeps the class its own branch gives it
    expect(classifyPeerCommand(command, shellWords(preview).slice(2))).toBe("allowed"); // the printed line runs as itself
  }
  // No preview form, or a built form that would still be refused: the refusal names nothing rather than a second refusal.
  for (const [command, args] of [
    ["upgrade", ["--yes"]], ["restart", ["--yes"]], ["task", ["unassign", "1"]], ["queue", ["show", "d1"]], ["settings", ["reload"]],
    ["init", ["--yes", "--verbose"]], ["settings", ["edit", "sdlc.toml", "set", "mode", "\"off\"", "--yes", "--json"]],
    // A person-only setting has no preview an agent shell may run: the hub previews only a key a peer could also set, so its
    // refusal names nothing rather than a line the daemon answers with the same reservation.
    ["settings", ["set", "routing.claude", "implement", "--now"]], ["settings", ["set", "instructed.mode", "intent", "--now"]],
    ["sdlc", ["merge", "1", "--yes", "--verbose"]], ["roadmap", ["import-github", "--apply", "--json", "--verbose"]],
  ] as [string, string[]][]) expect(peerPreviewAlternative(command, args)).toBeUndefined();
  // AC5: a preview flag next to an apply flag, an unknown argument, or a preview flag used as a value is refused as before, and the apply forms
  // keep the class they had (`doctor --orphans --kill` was and stays the conductor's; the rest are the person's).
  for (const [command, args] of [
    ["init", ["--dry-run", "--yes"]], ["doctor", ["--orphans", "--kill"]], ["releases", ["prune", "--apply", "--json"]],
    ["init", ["--dry-run", "--verbose"]], ["doctor", ["--orphans", "--loud"]], ["settings", ["set", "routing.claude", "implement", "--preview", "--json"]],
    ["releases", ["prune", "--kind"]], ["settings", ["edit", "sdlc.toml", "set", "mode"]],
    // The preview flag in a value slot: `--preview` where `--kind`'s value or the setting's value belongs is not the preview form.
    ["releases", ["prune", "--kind", "--preview"]], ["settings", ["set", "routing.claude", "--preview"]],
  ] as [string, string[]][]) expect(classifyPeerCommand(command, args)).not.toBe("allowed");
});

// #812 Allowed (round 2): only the forms the daemon admits for a tools connection; every demoted row sits in its command's block as a console expectation.

test("#2245: a native launcher's own preview arm is allowed, and its start keeps the class beside an apply flag or for local", () => {
  // Each builtin entry but `local` prints the launch it would use on --print-command/--dry-run and starts nothing; a configured kind prints through its own entry.
  for (const kind of ["claude", "codex", "kimi", "pi", "qwen", "jcode", "agy"]) {
    for (const flag of ["--print-command", "--dry-run"]) expect(classifyPeerCommand(kind, [flag])).toBe("allowed");
    expect(classifyPeerCommand(kind, [])).toBe("conductor");
    expect(classifyPeerCommand(kind, ["--dry-run", "--yes"])).toBe("conductor"); // a preview beside an apply flag is not the preview form
  }
  expect(classifyPeerCommand("local", ["--dry-run"])).toBe("conductor"); // local carries no preview arm, so neither flag demotes it
  expect(classifyPeerCommand("local", ["--print-command"])).toBe("conductor");
  expect(classifyPeerCommand("pause", ["kimi"])).toBe("conductor");
  expect(classifyPeerCommand("resume", ["kimi"])).toBe("conductor");
});

// queue list, bare roster (+ display flags), settings/list/get, sdlc status|explain|queue|release|costs|metrics, release show, backlog list and release list need a daemon check (#812 follow-up).
const allowedForms: readonly [string, readonly string[], PeerCommandAccess][] = [
  ["doctor", [], "allowed"],
  ["doctor", ["--json"], "allowed"],
  ["doctor", ["--full"], "allowed"],
  ["doctor", ["--color=always"], "allowed"],
  ["doctor", ["--stale-anchors"], "allowed"],
  ["doctor", ["--stale-anchors", "--json"], "allowed"],
  ["doctor", ["--orphans"], "allowed"], // #2245: the orphan report without --kill lists the registrations and reads no process table
  ["doctor", ["--orphans", "--json"], "allowed"],
  ["doctor", ["--orphans", "--kill", "--json"], "conductor"], // #818 routes doctor orphans kill to the conductor
  ["queue", ["list"], "allowed"],
  ["queue", ["list", "--peer", "kimi", "--json", "--color=never"], "allowed"],
  ["queue", ["show", "d1"], "conductor"],
  ["queue", ["resolve", "d1", "--action", "completed", "--reason", "done"], "conductor"],
  ["queue", ["discard", "--peer", "kimi", "--reason", "all"], "conductor"],
  ["roster", [], "allowed"],
  ["roster", ["--json"], "allowed"],
  ["roster", ["--color=always"], "allowed"],
  ["roster", ["add", "kimi"], "conductor"],
  ["roster", ["remove", "kimi", "--yes", "--now"], "conductor"],
  ["roles", [], "allowed"], // #1411 T2
  ["roles", ["--json", "--color=never"], "allowed"],
  ["roles", ["claude"], "console"],
  ["projects", [], "allowed"],
  ["projects", ["--json"], "allowed"],
  ["projects", ["remove", "p1"], "console"],
  ["models", ["status"], "allowed"],
  ["models", ["status", "--json", "--color=auto"], "allowed"],
  ["models", ["setup"], "console"],
  ["models", ["start"], "console"],
  ["models", ["stop"], "console"],
  ["recovery", ["status"], "allowed"],
  ["recovery", ["status", "op-1", "--json"], "allowed"],
  ["recovery", [], "console"],
  ["recovery", ["resume", "op-1"], "conductor"],
  ["recovery", ["abort", "op-1"], "conductor"],
  ["recovery", ["reattach", "op-1", "codex"], "console"],
  ["upgrade", ["--dry-run"], "allowed"],
  ["upgrade", ["--dry-run", "--json"], "allowed"],
  ["upgrade", ["--to", "1.2.3", "--dry-run"], "allowed"],
  ["upgrade", [], "console"],
  ["upgrade", ["--dry-run", "--yes"], "console"],
  ["upgrade", ["--yes"], "console"],
  ["restart", ["--dry-run"], "allowed"],
  ["restart", ["--dry-run", "--json", "--color=never"], "allowed"],
  ["restart", [], "console"],
  ["restart", ["--yes"], "conductor"],
  ["restart", ["--dry-run", "--yes"], "console"],
  ["settings", [], "allowed"],
  ["settings", ["list"], "allowed"],
  ["settings", ["list", "--json"], "allowed"],
  ["settings", ["get", "routing.claude"], "allowed"],
  ["settings", ["get", "routing.claude", "--json"], "allowed"],
  ["settings", ["set", "routing.claude", "implement"], "console"],
  // #2245: the hub previews only a key a peer may also set; a person-only key keeps both forms the person's.
  ["settings", ["set", "routing.claude", "implement", "--preview"], "console"],
  ["settings", ["set", "instructed.mode", "intent", "--preview"], "console"],
  ["settings", ["set", "research.enabled", "true", "--preview"], "allowed"],
  ["settings", ["set", "roster.kimi", "false", "--preview"], "allowed"],
  ["settings", ["undo"], "console"],
  ["settings", ["reload"], "console"],
  ["settings", ["edit", "sdlc.toml", "set", "mode", "\"off\"", "--yes"], "console"],
  ["settings", ["edit", "sdlc.toml", "set", "mode", "\"off\"", "--preview"], "allowed"], // #2245
  ["settings", ["backups"], "console"],
  ["init", [], "console"],
  ["init", ["--dry-run"], "allowed"], // #2245
  ["init", ["--dry-run", "--json", "--profile", "dev"], "allowed"],
  ["releases", ["prune"], "allowed"], // #2245: without --apply it prints what it would remove
  ["releases", ["prune", "--kind", "capture", "--older-than", "30", "--json"], "allowed"],
  ["releases", ["prune", "--apply"], "console"],
  ["releases", ["list"], "console"],
  ["roadmap", ["import-github"], "allowed"], // #2245: no --apply is the dry run
  ["roadmap", ["import-github", "--repo", "o/r", "--json"], "allowed"],
  ["roadmap", ["import-github", "--apply"], "console"],
  ["sdlc", ["status"], "allowed"],
  ["sdlc", ["status", "42"], "allowed"],
  ["sdlc", ["explain", "42"], "allowed"],
  ["sdlc", ["queue", "STAIXBWLB/agent-hub"], "allowed"],
  ["sdlc", ["release", "STAIXBWLB/agent-hub"], "allowed"],
  ["sdlc", ["costs"], "console"],
  ["sdlc", ["metrics", "--since", "2026-10-01"], "console"],
  ["sdlc", ["export", "42"], "console"],
  ["sdlc", ["record", "42", "{}"], "conductor"],
  ["sdlc", ["train", "report"], "console"],
  ["sdlc", ["release-assign", "42", "1", "none", "reason"], "conductor"],
  ["backlog", ["list"], "console"],
  ["backlog", ["list", "--json", "--full", "--color=always"], "console"],
  ["backlog", ["add", "implement", "a title"], "console"],
  ["backlog", ["pull", "42"], "conductor"],
  ["release", ["list"], "conductor"],
  ["release", ["show", "0.18.0"], "allowed"],
  ["release", ["new", "0.18.0", "goal", "1"], "console"],
  ["release", ["freeze", "0.18.0", "1"], "console"],
];

test("#812 Allowed: every read-only form classifies allowed and each listed neighbour keeps its class", () => {
  for (const [command, args, access] of allowedForms) expect([command, args.join(" "), classifyPeerCommand(command, args)]).toEqual([command, args.join(" "), access]);
});

test("#812 AC1: every ahub help command has a class, so classification never throws", () => {
  const classes: readonly PeerCommandAccess[] = ["allowed", "conductor", "console"];
  for (const entry of HELP) {
    for (const word of helpCommands(entry)) expect(classes).toContain(classifyPeerCommand(word, []));
  }
});


test("#494 read forms keep planner reports and malformed/mutating neighbours closed", () => {
  expect(classifyPeerCommand("release", ["list"])).toBe("conductor");
  for (const [command, args] of [
    ["queue", ["list", "--peer", "pi", "--json"]], ["roster", ["--json"]],
    ["settings", ["get", "research.enabled", "--json"]],
    ["sdlc", ["release", "owner/repository", "1", "2"]], ["release", ["show", "version"]],
  ] as [string, string[]][]) expect(classifyPeerCommand(command, args)).toBe("allowed");
  for (const [command, args] of [
    ["queue", ["list", "--peer"]], ["queue", ["list", "--yes"]], ["queue", ["list", "--verbose"]], ["roster", ["--now"]], ["roster", ["--verbose"]],
    ["settings", ["get"]], ["settings", ["get", "x", "y"]], ["settings", ["list", "--now"]],
    ["sdlc", ["queue"]], ["sdlc", ["status", "1", "2"]],
    ["sdlc", ["costs"]], ["sdlc", ["metrics"]], ["release", ["show"]],
    ["release", ["list", "extra"]], ["release", ["list", "--unknown"]], ["backlog", ["list"]],
  ] as [string, string[]][]) expect(classifyPeerCommand(command, args)).toBe("console");
});


test("#494 keeps the merged SDLC renderer flags on public reads only", () => {
  for (const sub of ["status", "explain", "queue", "release"]) {
    const positional = sub === "queue" || sub === "release" ? ["owner/repo"] : ["1"];
    for (const flag of ["--json", "--color=auto", "--color=always", "--color=never"])
      expect(classifyPeerCommand("sdlc", [sub, ...positional, flag])).toBe("allowed");
    expect(classifyPeerCommand("sdlc", [sub, ...positional, "--full"])).toBe("console");
  }
  for (const sub of ["costs", "metrics"])
    expect(classifyPeerCommand("sdlc", [sub, "--json", "--color=never"])).toBe("console");
  expect(classifyPeerCommand("sdlc", ["authorize-release", "--json", "--color=never"])).toBe("conductor");
  expect(liveTestRefusal("sdlc", ["authorize-release", "1.2.3", "--json", "--color=never"])).toBe(true);
});

// #933: the console class shrinks to trust, money, attribution and interactive terminals. One row per form the issue lists.
const consoleClassForms: readonly [string, readonly string[], PeerCommandAccess][] = [
  // the person keeps these
  ["permission", ["pi", "never-ask", "--yes"], "console"],
  ["agents", ["trust", "codex-review", "0.165.0"], "console"],
  ["agents", ["--json"], "allowed"],
  ["role", ["assign", "codex", "backend-engineer"], "console"],
  ["budget", ["set", "claude", "1"], "console"],
  ["budget", ["resume", "claude"], "console"],
  ["say", ["--as-user", "hello"], "console"],
  ["task", ["cancel", "1", "--reason", "x", "--as-user"], "console"],
  ["board", ["import", "github", "--label", "x", "--as-user=1"], "console"],
  ["pi", ["--replace-session", "--session-file", "preserved.jsonl"], "console"],
  ["pet", ["--window"], "allowed"],
  ["watch", ["kimi"], "console"],
  ["recovery", ["reattach", "op-1", "codex"], "console"],
  ["no-such-command", [], "console"],
  ["restart", ["--yes"], "conductor"], // #900 continuation proof
  ["task", ["unassign", "1"], "conductor"], // #900 keeps the actual actor
  ["route", ["set", "x"], "console"], // route has no form beyond explain
  ["route", ["explain", "1"], "allowed"],
  // conductor: operational, audited once by the daemon
  ["research", ["backfill"], "conductor"],
  ["bench", ["run", "suite.json", "--arm", "x"], "conductor"],
  ["board", ["import", "github", "--label", "ready"], "conductor"],
  ["upgrade", ["--to", "1.2.3", "--yes"], "conductor"], // #900 continuation proof; parser validates the target
  ["upgrade", ["--to", "1.2.3", "--yes", "--dry-run"], "console"],
  ["upgrade", ["--dry-run"], "allowed"],
  ["jcode", [], "conductor"],
  ["agy", [], "conductor"],
  ["settings", ["set", "tasks.escalate_after", "4"], "conductor"],
  ["settings", ["set", "tasks.queue_backpressure.max_queued", "10"], "console"], // money: limits automatic offers (queue-backpressure-config test)
  ["settings", ["set", "tasks.queue_backpressure.max_oldest_s", "60"], "console"],
  ["settings", ["set", "tasks.wip_limits.codex", "2"], "console"],
  ["settings", ["set", "tasks.auto_pull", "true"], "console"],
  ["settings", ["set", "permission_modes.codex", "ask"], "console"],
  ["settings", ["set", "planner", "codex"], "console"],
  ["source", ["add", "notes.md"], "conductor"],
  ["source", ["list"], "console"],
  ["intake", ["approve", "3"], "conductor"],
  ["intake", ["discard", "3"], "console"],
  ["schedule", ["run", "nightly"], "conductor"],
  ["schedule", ["pause", "nightly"], "conductor"],
  ["schedule", ["resume", "nightly"], "conductor"],
  ["schedule", ["list"], "console"],
  // #1522 (hub task 969): an agent shell runs the memory family as itself, recorded as the agent; graph, the suggestion judgments and every other command stay the person's
  ...["promote", "demote", "forget", "supersede", "rebuild"].map((sub): [string, string[], PeerCommandAccess] => ["memory", [sub, "x"], "allowed"]),
  ["memory", ["machine", "--label", "office"], "allowed"],
  ["memory", ["sync"], "allowed"],
  ["memory", ["sync", "--remote", "git@example.com:o/r.git"], "allowed"],
  ["memory", ["graph", "x"], "console"],
  ["memory", ["confirm", "x"], "console"],
  ...["new", "state", "done", "take"].map((sub): [string, string[], PeerCommandAccess] => ["goal", [sub, "x"], "console"]),
  ["goal", ["link", "x", "1"], "conductor"], // the daemon records the peer as the link's actor
  ["goal", ["take", "x", "--force"], "console"],
  // any agent, as itself, on its own task (the daemon refuses another peer's)
  ["task", ["cancel", "1", "--reason", "obsolete"], "allowed"],
  ["task", ["label", "1", "ok"], "allowed"],
  ["task", ["role", "1", "none"], "allowed"],
  ["deliverables", [], "allowed"],
  ["deliverables", ["--task", "1", "--check"], "allowed"],
];

test("#933: the fixture table covers every console, conductor and own-task row of the issue", () => {
  for (const [command, args, access] of consoleClassForms) expect([command, args.join(" "), classifyPeerCommand(command, args)]).toEqual([command, args.join(" "), access]);
});

// #999: even an opted-in machine cannot let an agent toggle its own approval policy.
test("autonomy mutations are person-only, including the explicit live-test bypass", () => {
  for (const args of [["on"], ["on", "--yes"], ["off"], ["status", "--json"]]) {
    expect(classifyPeerCommand("autonomy", args)).toBe("console");
    expect(liveTestRefusal("autonomy", args)).toBeTruthy();
  }
});

// #1084: `autonomy`, `deliverables` and `usage` were in the command table but not in the label table, so an agent shell's refusal and the audit line said "ahub unknown".
test("session title audit labels never contain the peer or sensitive title operands (#1055)", () => {
  for (const args of [["private-peer", "Sensitive student record title"], ["local", "--reason=secret", "731"], []]) {
    expect(cliCommandLabel("title", args)).toBe("title");
  }
});

test("no command in the CLI command table is labelled unknown, in the refusal or the audit line (#1084)", () => {
  const source = parseSource("src/cli/command-table.ts", readFileSync(join(import.meta.dir, "../src/cli/command-table.ts"), "utf8"));
  const table = findSymbol(source, "commandLoaders").find(span => ts.isVariableDeclaration(span.node));
  expect(table).toBeDefined();
  const initializer = (table!.node as ts.VariableDeclaration).initializer;
  const literal = initializer && ts.isCallExpression(initializer) ? initializer.arguments[0] : initializer;
  expect(literal && ts.isObjectLiteralExpression(literal)).toBe(true);
  const names = (literal as ts.ObjectLiteralExpression).properties.flatMap(property => ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? [property.name.text] : []);
  expect(names.length).toBeGreaterThan(60);
  expect(names).toEqual(expect.arrayContaining(["autonomy", "usage", "deliverables", "task", "setup"]));
  for (const name of names) {
    const label = cliCommandLabel(name, []);
    expect({ name, label: label === "unknown" ? label : "named" }).toEqual({ name, label: "named" });
    expect(label.split(" ")[0]).toBe(name);
    expect(peerCommandRefusal("claude", label)).not.toContain("ahub unknown");
  }
});

test("autonomy, usage and deliverables name their subcommand and never an operand (#1084)", () => {
  expect(cliCommandLabel("autonomy", ["status"])).toBe("autonomy status");
  expect(cliCommandLabel("autonomy", ["status", "--json"])).toBe("autonomy status");
  expect(cliCommandLabel("autonomy", ["--json", "status"])).toBe("autonomy status");
  expect(cliCommandLabel("autonomy", ["on", "--all-projects", "--yes"])).toBe("autonomy on");
  expect(cliCommandLabel("autonomy", ["off"])).toBe("autonomy off");
  expect(cliCommandLabel("autonomy", [])).toBe("autonomy");
  expect(cliCommandLabel("autonomy", ["PRIVATE_OPERAND"])).toBe("autonomy");
  expect(cliCommandLabel("usage", ["limits", "--peer", "PRIVATE_OPERAND"])).toBe("usage limits");
  expect(cliCommandLabel("usage", ["total"])).toBe("usage total");
  expect(cliCommandLabel("usage", ["--by", "PRIVATE_OPERAND"])).toBe("usage");
  expect(cliCommandLabel("deliverables", ["--task", "PRIVATE_OPERAND"])).toBe("deliverables");
  // Read-only `autonomy status` stays person-only (unchanged by #1084); the refusal now names it.
  expect(classifyPeerCommand("autonomy", ["status"])).toBe("console");
  expect(peerCommandRefusal("claude", cliCommandLabel("autonomy", ["status"]))).toStartWith("claude cannot run ahub autonomy status; the person runs it in ahub console or a terminal");
  // The audit reader accepts exactly the labels the writer produces.
  for (const label of ["autonomy status", "autonomy on", "autonomy off", "autonomy", "usage limits", "usage total", "usage", "deliverables"]) {
    const [command = "", ...rest] = label.split(" ");
    expect(cliCommandLabel(command, rest)).toBe(label);
  }
});


test("guidance preserves the authenticated peer and refuses live-test promotion for writes", () => {
  for (const operation of ["create", "list", "show", "withdraw"]) {
    expect(classifyPeerCommand("guidance", [operation])).toBe("allowed");
    expect(cliCommandLabel("guidance", [operation, "SECRET_ARGUMENT"])).toBe(`guidance ${operation}`);
  }
  expect(classifyPeerCommand("guidance", ["activate"])).toBe("console");
  for (const operation of ["create", "withdraw"]) expect(liveTestRefusal("guidance", [operation])).toBe(true);
});

// #1403 A4, hub task 933: the daemon admits the one configured conductor for `sdlc audit start|show` exactly as for `sdlc survey`, so the CLI must classify them the same way.
test("sdlc audit start and show are conductor forms like sdlc survey, live-test refuses start only, and unknown audit forms stay person-only", () => {
  for (const kind of ["survey", "audit"]) {
    for (const args of [[kind, "start"], [kind, "start", "--json"], [kind, "show"], [kind, "show", "3", "--json"]]) expect(classifyPeerCommand("sdlc", args), args.join(" ")).toBe("conductor");
    expect(liveTestRefusal("sdlc", [kind, "start"])).toBe(true);
    expect(liveTestRefusal("sdlc", [kind, "show"])).toBe(false);
    expect(cliCommandLabel("sdlc", [kind, "start", "--since", "SECRET_CANARY"])).toBe(`sdlc ${kind} start`);
    expect(cliCommandLabel("sdlc", [kind, "show", "SECRET_CANARY"])).toBe(`sdlc ${kind} show`);
  }
  expect(classifyPeerCommand("sdlc", ["audit", "start", "--as-user"])).toBe("console");
  expect(classifyPeerCommand("sdlc", ["audit"])).toBe("console");
  expect(classifyPeerCommand("sdlc", ["audit", "delete"])).toBe("console");
  expect(cliCommandLabel("sdlc", ["audit", "delete", "SECRET_CANARY"])).toBe("sdlc audit");
});
