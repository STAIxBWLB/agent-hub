import { conductorOperation, operationalRosterSettingKey, operationalSettingKey, OPERATIONAL_PERSON_GUIDANCE } from "../hub/operational-authority.ts";
import { nativeCliMarkerPeer } from "../adapters/definitions/native-identity-defaults.ts";
import { recoveryPresentationFlag } from "./recovery-presentation-options.ts";
import { shellQuote } from "./shell-quote.ts";
import { parseSettingsEditArgs } from "./settings-edit.ts";
import { declaredKind } from "../adapters/declaration-resolution.ts";
import { NATIVE_ADAPTER_POLICY } from "../adapters/definitions/native-adapter-policy.ts";
import { isBuiltinAdapterKind, NATIVE_CLI_HELP } from "../adapters/definitions/native-help.ts";
import type { AdapterDefinition, KindMap, ProjectAdapterCatalog } from "../adapters/registry-types.ts";

const builtinKinds = { has: isBuiltinAdapterKind };

function builtinCliPolicy(kind: string): Pick<AdapterDefinition, "cli"> | undefined {
  return isBuiltinAdapterKind(kind) ? NATIVE_ADAPTER_POLICY[kind] : undefined;
}


/** Recovery reads this declaration before delegating to another package's CLI. */
// used-by: src/cli/upgrade-runtime.ts
export const LIVE_TEST_SUPPORTED = true;

/** Presentation prefixes cannot hide a person's recovery action from authorization. */
function recoveryAction(args: readonly string[]): string | undefined {
  return args.find(arg => !recoveryPresentationFlag(arg));
}

export const LIVE_TEST_PERSON_REFUSAL = "live-test cannot write person-attributed content; use peer tools or a person's terminal";

/** Person verdicts and user-authored workflow content are never delegated. */
const isBudgetRenewal = (command: string, args: readonly string[]): boolean =>
  command === "budget" && args.find(arg => !["--json", "--full", "--ascii"].includes(arg) && !arg.startsWith("--color=")) === "renew";
const hasActionPolicyDefaultFlag = (args: readonly string[]): boolean => args.some(arg => arg === "--action-policy-enabled" || arg.startsWith("--action-policy-enabled="));

export function liveTestRefusal(command: string, args: readonly string[], context: { repairedFresh?: boolean } = {}): boolean {
  if (builtinCliPolicy(command)?.cli.personOnlyFlags?.some(flag => args.includes(flag))) return true;
  if (command === "doctor" && args.includes("--remove-gateway-pin")) return true;
  if (command === "setup" && hasActionPolicyDefaultFlag(args)) return true;
  if (command === "roadmap" && ![undefined, "list", "show", "--json"].includes(args[0])) return true;
  if (command === "roadmap" && args[0] === "--json" && ![undefined, "list", "show"].includes(args[1])) return true;
  if (command === "sdlc" && args[0] === "configure") return true;
  // #1540: retargeting a stopped project's runtime or every stopped one is the person's choice of which code runs next; an agent shell must not reach it through `--live-test`.
  if (command === "upgrade" && args.includes("--all-stopped")) return true;
  // #1781: removing shared release entries across every project is the person's act; an agent shell must not reach `releases prune --apply` through `--live-test`. Preview and `releases list` stay delegable.
  if (command === "releases" && args[0] === "prune" && args.includes("--apply")) return true;
  if (command === "lineage" && args[0] === "link") return true;
  // #2252: the handoff forms are the conductor's now, so a delegated `--live-test` run must not carry them out as the person. The list is a read.
  if (command === "task" && args[0] === "handoff" && (args.includes("--sync") || args.includes("--project"))) return true;
  if (command === "guidance" && ["create", "withdraw"].includes(args[0] ?? "")) return true;
  if (command === "sdlc" && args[0] === "survey" && args[1] !== "show") return true;
  // #1403 A4: starting a security audit files a task; only `show` stays a live-test read.
  if (command === "sdlc" && args[0] === "audit" && args[1] !== "show") return true;
  if (isBudgetRenewal(command, args)) return true;
  if (command === "model") return true; // #1317: even listing runtime overrides is person-only, never live-test delegated.
  if (command === "sdlc" && (args[0] === "authorize-release" || args[0] === "plan-review" || args[0] === "release-assign" || args[0] === "merge" || args[0] === "train" && args[1] !== "report")) return true;
  if (args.some(arg => arg === "--as-user" || arg.startsWith("--as-user="))) return true;
  if (command === "pet" && (args.includes("--window") || args.includes("--palette"))) return false;
  const sub = command === "recovery" ? recoveryAction(args) : args.find(arg => arg !== "--json");
  return ["task", "role", "goal", "deliverables", "source", "broker", "schedule", "intake"].includes(command)
    || (command === "room" && !["list", "status"].includes(sub ?? ""))
    || (command === "backlog" && sub !== "list") || (command === "release" && sub !== "show")
    || (command === "memory" && sub !== "graph")
    // #601: a campaign's draft, revise, approve and close are the person's verdicts; only `show` is a read. Without this an agent shell could run them as the person through `--live-test`.
    || (command === "study" && sub !== "show" && sub !== "experiments")
    || (command === "recovery" && (sub === "reattach" || sub === "dispose" && context.repairedFresh === true))
    || (command === "board" && args[0] === "import") || (command === "sdlc" && (args[0] === "record" || args[0] === "accept" || args[0] === "accept-departure" || args[0] === "adopt-merge"))
    || (command === "bench" && args.find(arg => arg !== "--json") === "run") || command === "pet"
    // #691: trusting an untested agent CLI version is the person's consent, never a delegated live-test operation.
    || command === "autonomy" || command === "title"
    // #1064 T3: a stamp is a person's record that they reviewed a document; no delegation, live-test or otherwise, may write one.
    || (command === "specs" && args[0] === "stamp")
    // #1057: removing a worktree and its branch is the person's own act, in their own terminal; no delegation, live-test or otherwise, may confirm a tidy.
    || (command === "worktrees" && args.some(arg => arg === "--confirm" || arg.startsWith("--confirm=")))
    || (command === "agents" && !args.every(arg => arg === "--json"))
    // #1811 T4: reading Orca for account labels is the person's own step; an agent shell never imports account declarations.
    || command === "accounts"
    // #1053: an answer is the person's choice, recorded as the person's; an agent that could run it through `--live-test` would answer its own hub_ask as the person. Any operand answers (the set, a pick, --other); a bare listing stays allowed.
    || (command === "answer" && args.some(arg => arg !== "--json" && arg !== "--full" && !arg.startsWith("--color=")))
    // #1054: a receipt is the person's record that they read a result and clears their unread need; no delegation, live-test or otherwise, may write one. A plain listing stays allowed.
    || (command === "results" && args.some(arg => arg === "--read" || arg.startsWith("--read=") || arg === "--read-all" || arg === "--unread-last"))
    // A takeover is a person-authored lifecycle decision; never let an agent delegate it through --live-test.
    || command === "peer";
}

type CliIdentity =
  | { role: "console" }
  | { role: "tools"; peer: string }
  | { role: "invalid"; reason: string };

/** Honest defaults for native shells, not authentication against an agent that can edit its environment. */
export function detectCliIdentity(env: Readonly<Record<string, string | undefined>>, instances?: KindMap): CliIdentity {
  const hub = env.AGENTHUB_PEER_ID;
  const claude = env.CLAUDECODE;
  const session = env.CLAUDE_CODE_SESSION_ID;
  const codex = env.CODEX_THREAD_ID;
  const invalid = (reason: string): CliIdentity => ({ role: "invalid", reason });
  if (hub !== undefined && (!/^[a-z][a-z0-9-]{0,31}$/.test(hub) || /\s/.test(hub) || ["user", "hub", "digest"].includes(hub))) return invalid("invalid AGENTHUB_PEER_ID marker");
  if (claude !== undefined && claude !== "1") return invalid("invalid CLAUDECODE marker");
  if (session !== undefined && (!session || /\s/.test(session))) return invalid("invalid CLAUDE_CODE_SESSION_ID marker");
  if (codex !== undefined && (!codex || /\s/.test(codex))) return invalid("invalid CODEX_THREAD_ID marker");
  if (session !== undefined && claude === undefined) return invalid("CLAUDE_CODE_SESSION_ID without CLAUDECODE marker");
  if (claude !== undefined && codex !== undefined) return invalid("conflicting native agent markers");
  const native = nativeCliMarkerPeer(claude !== undefined, codex !== undefined);
  if (hub !== undefined && native !== undefined && (isBuiltinAdapterKind(hub) ? hub : declaredKind(hub, instances, builtinKinds) ?? hub) !== native) return invalid("AGENTHUB_PEER_ID conflicts with native agent marker");
  const peer = hub ?? native;
  return peer === undefined ? { role: "console" } : { role: "tools", peer };
}

// used-by: test/identity.test.ts
export type PeerCommandAccess = "allowed" | "conductor" | "console";

/** #1522: the `ahub memory` subcommands an agent shell runs (reads, and the changes amem records under the agent's own name). Anything else in the family stays the person's. */
// used-by: test/memory-agent-shell.test.ts
export const AGENT_MEMORY_SUBS: readonly string[] = ["profile-check", "list", "search", "show", "suggestions", "machine", "sync", "import", "dedupe", "promote", "demote", "forget", "supersede", "rebuild", "decay", "declined"];
/** The ones that change memory and record an actor: `memoryCommand` runs these under the agent's attribution. Reads and the two review previews run unchanged. */
export const AGENT_MEMORY_RECORDING_SUBS: readonly string[] = ["sync", "import", "dedupe", "promote", "demote", "forget", "supersede", "rebuild"];

/** Flags the read-only forms of #812 accept: display options that change no behaviour. */
const peerReadFlags = (args: readonly string[]): boolean =>
  args.every((arg) => ["--json", "--full", "--verbose", "--color=always", "--color=never", "--color=auto"].includes(arg) || arg.startsWith("--color="));

/**
 * The read-only command forms #812 makes Allowed: command -> subcommand -> what the rest of argv may hold.
 * positional: bare words naming what to read (an operation id, a task, a release, a repo);
 * valueFlags: options consuming one value an agent may name (--peer, --to, --since).
 * A subcommand of "" is the bare form: display flags only. dryRun is checked separately for upgrade and restart.
 */
interface PeerReadForm {
  positional?: number;
  minimum?: number;
  valueFlags?: readonly string[];
  displayFlags?: readonly string[];
}
const publicReadDisplayFlags = ["--json", "--full", "--color=auto", "--color=always", "--color=never"] as const;
const sdlcReadDisplayFlags = ["--json", "--color=auto", "--color=always", "--color=never"] as const;
const peerReadForms: Readonly<Record<string, Readonly<Record<string, PeerReadForm>>>> = {
  // #1057: listing the shelf and previewing a tidy are reads an agent may run; `tidy --confirm` and any other form fall to `console` below, and live-test refuses them.
  worktrees: { "": { displayFlags: ["--json", "--full", "--color=auto", "--color=always", "--color=never"] }, tidy: { displayFlags: ["--json", "--color=auto", "--color=always", "--color=never"] } },
  specs: { "stamp-plan": { positional: 2000, minimum: 1, displayFlags: [] }, list: { displayFlags: ["--json"] }, check: { valueFlags: ["--base"], displayFlags: ["--json", "--require-fresh"] }, covers: { positional: 2000, minimum: 1, displayFlags: [] } },
  room: { list: { displayFlags: ["--json"] }, status: { positional: 1, displayFlags: ["--json"] } },
  queue: { list: { valueFlags: ["--peer"], displayFlags: [...publicReadDisplayFlags, "--all"] } },
  roster: { "": { displayFlags: publicReadDisplayFlags } },
  // #1411 T2: who holds which flow role, read from the running hub; nothing else takes this command.
  roles: { "": { displayFlags: sdlcReadDisplayFlags } },
  settings: { "": { displayFlags: ["--json"] }, list: { displayFlags: ["--json"] }, get: { positional: 1, minimum: 1, displayFlags: ["--json"] } },
  // #814 renders these reads for people and keeps JSON as an explicit data format.
  sdlc: { status: { positional: 1, displayFlags: sdlcReadDisplayFlags }, explain: { positional: 1, displayFlags: sdlcReadDisplayFlags }, queue: { positional: 1, minimum: 1, displayFlags: sdlcReadDisplayFlags }, release: { positional: 33, minimum: 1, displayFlags: sdlcReadDisplayFlags } },
  release: { show: { positional: 1, minimum: 1, displayFlags: [] } },
  // #601: reading a campaign is harmless for any agent (the hub stubs a private one); draft, revise, approve and close fall to `console`.
  study: { evidence: { positional: 1, minimum: 1, valueFlags: ["--revision"], displayFlags: sdlcReadDisplayFlags }, show: { positional: 1, valueFlags: ["--after"], displayFlags: sdlcReadDisplayFlags }, experiments: { valueFlags: ["--campaign", "--attempt", "--after", "--events-after", "--plan", "--baseline", "--variant"], displayFlags: sdlcReadDisplayFlags } },
  projects: { "": {} },
  models: { status: {} },
  recovery: { status: { positional: 1 } },
};

/**
 * #2245: a form that applies a change is never a preview, whatever else it carries. `--now` is a roster add/remove trigger,
 * `--kill` ends processes and `--confirm`/`--apply`/`--yes` each commit what the same command prints without them.
 */
const peerApplyFlags = ["--yes", "--apply", "--confirm", "--kill", "--now"] as const;
const hasPeerApplyFlag = (arg: string): boolean => peerApplyFlags.some((flag) => arg === flag || arg.startsWith(`${flag}=`));

/**
 * #2245: a native launcher carries its own preview arm, so it is not in the table below. `--print-command` or `--dry-run` prints the argv it
 * would use and starts nothing (`src/cli/native-cli-entry-*.ts`, `src/adapters/agy/entry.ts`). The builtin set is read from each launcher's own
 * usage, the same fact `ahub help` takes its example from, so `local` (which advertises neither flag) keeps its class; a catalog kind outside
 * the builtin set prints through `configured-pull-entry.ts` / `configured-acp-entry.ts`, both of which return before the version probe and
 * before `connect()`.
 */
const advertisesPreviewFlag = (kind: keyof typeof NATIVE_CLI_HELP): boolean =>
  NATIVE_CLI_HELP[kind].cli.usage.some(([usage]) => usage.includes("--print-command") || usage.includes("--dry-run"));
const hasNativePreviewForm = (kind: string): boolean => !isBuiltinAdapterKind(kind) || advertisesPreviewFlag(kind);

/**
 * #2245: the preview form of a command that has one — the same command computing what it would do and applying nothing.
 * The person's instruction of 2026-12-16: every agent session may run the preview form; the form that applies keeps the class
 * its own branch gives it, and its refusal names the preview (`peerPreviewAlternative`). required: flags without which the form
 * is the applying one. There is no blanket `--dry-run` rule: a command enters this table with its own shape and a test.
 */
interface PeerPreviewForm extends PeerReadForm {
  required?: readonly string[];
  /** A form whose words interleave (`set <path> <json>`) is read by its own parser instead of the read-form's flat flag shape. */
  accept?: (args: readonly string[]) => boolean;
}
/**
 * #2245: `settings set` previews only a key the daemon would also let a peer apply — an operational key or a roster
 * participation leaf. A person-only key (`routing.claude`, `instructed.mode`) keeps both forms the person's, and the hub's
 * public settings read withholds what its preview would print, so that refusal names no preview.
 */
const settingsSetPreview = (args: readonly string[]): boolean =>
  readFormArgs(args, { positional: 2, minimum: 2, displayFlags: ["--preview"] })
  && (operationalSettingKey(args[0]) || operationalRosterSettingKey(args[0]));
const peerPreviewForms: Readonly<Record<string, Readonly<Record<string, PeerPreviewForm>>>> = {
  // init.ts: `--dry-run` never prompts and plans a new or an existing project; the setting flags are the usage's own list.
  init: { "": { valueFlags: ["--profile", "--agents", "--sdlc", "--required-checks", "--coordination", "--spec-review", "--conductor", "--planner", "--reviewer", "--autonomy"],
    displayFlags: ["--dry-run", "--json", "--no-jcode-home", "--shadow", "--release-guard", "--memory", "--no-memory", "--research", "--no-research",
      "--snapshots", "--no-snapshots", "--pi", "--no-pi", "--specs", "--no-specs", "--alean", "--no-alean", "--arev", "--no-arev", "--track-config", "--no-track-config"], required: ["--dry-run"] } },
  // settings.ts sends only settings_preview; the daemon checks the key's class and previews the same lines a set would print.
  // `--json` is not in that subcommand's own flags (settings.ts allowed.set), so it is not accepted here either.
  settings: {
    set: { required: ["--preview"], accept: settingsSetPreview },
    // settings-edit.ts requests config_edit_get and config_edit_preview, prints the diff and returns before the typed confirmation;
    // its words interleave, so its own parser decides. Without --preview (or with --yes) it is the applying form and stays console.
    edit: { required: ["--preview"], accept: (args) => typeof parseSettingsEditArgs(args) !== "string" },
  },
  // sdlc.ts asks the hub with dryRun: the daemon re-reads every gate in mode dry-run and writes nothing.
  sdlc: { merge: { positional: 1, minimum: 1, displayFlags: ["--dry-run", "--json", "--ascii", "--color=auto", "--color=always", "--color=never"], required: ["--dry-run"] } },
  // releases-inventory.ts: without `--apply` it lists what it would remove and says nothing was changed.
  releases: { prune: { valueFlags: ["--kind", "--older-than"], displayFlags: ["--json", "--ascii", "--color=auto", "--color=always", "--color=never"] } },
  // doctor.ts: `--orphans` without `--kill` reads the process table; `--kill` stays the conductor's (operational-authority.ts). Its own option
  // parser takes these flags anywhere in argv, so the orphan preview carries the same presentation flags outputOptions reads.
  doctor: { "": { displayFlags: ["--orphans", "--json", "--full", "--verbose", "--color=auto", "--color=always", "--color=never"], required: ["--orphans"] } },
  // roadmap.ts: no `--apply` is the dry run — it reads GitHub and the board, writes nothing, and the daemon admits it under the roadmap read fence.
  roadmap: { "import-github": { valueFlags: ["--repo"], displayFlags: ["--json"] } },
};

/** Whether argv matches one preview form exactly: no apply flag, the required preview flag, otherwise the read-form's own shape. */
const isPeerPreviewForm = (command: string, args: readonly string[]): boolean => {
  if (args.some(hasPeerApplyFlag)) return false;
  const subs = peerPreviewForms[command];
  if (subs === undefined) return false;
  const first = args[0];
  const bare = first === undefined || first.startsWith("--");
  const sub = bare ? "" : first;
  if (!Object.hasOwn(subs, sub)) return false;
  const form = subs[sub]!;
  const rest = bare ? args : args.slice(1);
  if (form.required && !form.required.every((flag) => rest.includes(flag))) return false;
  if (form.accept) return form.accept(rest);
  return readFormArgs(rest, form);
};

/** Whether argv matches one Allowed read-form of this command: display flags, the subcommand shape's values only. */
const readFormArgs = (args: readonly string[], { valueFlags = [], positional = 0, minimum = 0, displayFlags }: PeerReadForm = {}): boolean => {
  let positionals = 0;
  let expectValue: string | undefined;
  for (const arg of args) {
    if (expectValue !== undefined) {
      if (arg.startsWith("-")) return false;
      expectValue = undefined;
    } else if (valueFlags.includes(arg)) {
      expectValue = arg;
    } else if (arg.startsWith("--")) {
      if (displayFlags === undefined ? !peerReadFlags([arg]) : !displayFlags.includes(arg)) return false;
    } else if (positionals >= positional) {
      return false;
    } else {
      positionals++;
    }
  }
  return expectValue === undefined && positionals >= minimum;
};

const isPeerReadForm = (command: string, args: readonly string[]): boolean => {
  const subs = peerReadForms[command];
  if (subs === undefined) return false;
  // The bare form ("") carries no subcommand: args empty or all display flags; otherwise args[0] is the subcommand.
  const first = args[0];
  const bare = first === undefined || first.startsWith("--");
  const sub = bare ? "" : first;
  if (!Object.hasOwn(subs, sub)) return false;
  return readFormArgs(bare ? args : args.slice(1), subs[sub]!);
};

/**
 * A closed list: unknown commands cannot acquire console authority through an agent shell.
 * #812: the read-only forms matched by the branches just above the catch-alls are Allowed for any agent.
 * The branches above them are the older authority rules and stay unchanged.
 */
export function classifyPeerCommand(command: string, args: readonly string[], catalog?: ProjectAdapterCatalog): PeerCommandAccess {
  if (command === "setup" && hasActionPolicyDefaultFlag(args)) return "console";
  if (command === "model") return "console";
  if (command === "recovery" && recoveryAction(args) === "reattach") return "console";
  const native = catalog?.definitionOf(command) ?? builtinCliPolicy(command);
  if (native?.cli.personOnlyFlags?.some(flag => args.includes(flag))) return "console";
  if (command === "permission" || command === "watch") return "console";
  if (args.some((arg) => arg === "--as-user" || arg.startsWith("--as-user="))) return "console";
  // #2245: a preview computes what the same command would do and applies nothing, so every agent shell may run it. The table is
  // exact: no apply flag, no unknown flag, and the preview flag the form needs. Every apply form below keeps its own class.
  if (isPeerPreviewForm(command, args)) return "allowed";
  if (command === "roadmap") {
    const sub = args[0] === "--json" ? args[1] : args[0];
    if (sub === "state" && ["done", "dropped"].includes(args[2] ?? "")) return "console";
    // R3 (#1481): applying an import is the person's alone (#2245 moved the dry run into peerPreviewForms above, which writes nothing);
    // triage, accept and reject are the planner's own tools.
    if (sub === "import-github") return "console";
    if ((sub === "sync" || sub === "export") && args.includes("--apply")) return "conductor";
    return "allowed";
  }
  if (command === "answer" && args.includes("--instructed")) return "conductor";
  if (command === "pet" && (args.includes("--window") || args.includes("--palette"))) return "allowed";
  if (conductorOperation(command,args)) return "conductor";
  if (command === "stop") return "console";
  if (command === "sdlc" && ["release-guard", "release-guard-hook"].includes(args[0] ?? "")) return "allowed";
  if (command === "instruction-hook" || command === "instructed" && args[0] === "run") return "allowed";
  // #786, #1063, #1328: guarded merge, merge adoption and explicitly instructed release consent admit the person or unique configured conductor; the daemon checks the role.
  // #2248: spec and plan-departure acceptance join them; the person instructs the conductor in its own session and the daemon checks the role.
  if (command === "sdlc" && ["merge", "authorize-release", "adopt-merge", "configure", "accept", "accept-departure", "record", "release-assign", "plan-review"].includes(args[0] ?? "")) return "conductor";
  if (command === "sdlc" && args[0] === "train" && args[1] !== "report") return "conductor";
  if (command === "role") return ["list", "show"].includes(args[0] ?? "") ? "allowed" : "console";
  // The original tools identity reaches Tasks for read visibility or task-scoped link admission.
  if (command === "lineage") return ["show", "link"].includes(args[0] ?? "") ? "allowed" : "console";
  if (command === "guidance") return ["create", "list", "show", "withdraw"].includes(args[0] ?? "") ? "allowed" : "console";
  if (command === "task") {
    if (args[0] === "handoff" && args.includes("--list")) return "allowed";
    // Tasks.cancel checks conductor and planner authority (#2464). Label and role retain their own-task checks (#933).
    if (["propose", "show", "cancel", "label", "role"].includes(args[0] ?? "")) return "allowed";
    if (["assign", "escalate", "review-decide"].includes(args[0] ?? "")) return "conductor";
    return "console";
  }
  // #933: an agent's deliverable list holds only the rows hub_task_show would show it, through the same public screening (#317).
  if (command === "deliverables") return "allowed";
  // #933 lists `route` beyond `explain` as conductor, but the command has no other form: anything else is a usage error and stays closed.
  if (command === "route") return args[0] === "explain" ? "allowed" : "console";
  // #691: reading agent CLI versions is harmless; trusting an untested version on this machine is a person's.
  if (command === "agents") return args.every(arg => arg === "--json") ? "allowed" : "console";
  if (command === "accounts") return "console";
  // #247: reading the research measures and records is harmless (ids and counts only); #933 made backfill a conductor operation (above).
  if (command === "research") return args[0] === "backfill" ? "console" : "allowed";
  // #1522 (hub task 969): an agent shell runs the memory family as itself. The CLI wraps the writers in amem's agent attribution (`memoryCommand`), so the recorded and displayed actor is the agent, never the person.
  // Left to the person: `graph` (its labels are unscreened note text), `confirm`/`reject` (judgments of suggested links) and every command outside `memory`; hub verdicts are not memory commands.
  if (command === "memory") { const sub = args.find((arg) => arg !== "--json"); return sub === undefined || sub.startsWith("--") || AGENT_MEMORY_SUBS.includes(sub) ? "allowed" : "console"; }
  if (command === "goal") { const sub = args.find((arg) => arg !== "--json"); return sub === undefined || sub.startsWith("--") || ["list", "show"].includes(sub) ? "allowed" : "console"; }
  // #251: a run resets the bench project's tree and proposes work (#933: a conductor operation, above); reading results is harmless.
  // The subcommand is the first argument that is not --json, which the command accepts anywhere.
  if (command === "bench") return args.find((arg) => arg !== "--json") === "run" ? "console" : "allowed";
  if (command === "budget") return !args.length || args.every((arg) => arg === "--json" || arg === "--full" || arg.startsWith("--color=")) ? "allowed" : "console";
  // #812 Allowed: the read-only forms below print what the person sees and change nothing. Each command's
  // other forms fall to the existing rules underneath, so every older branch above and below keeps its class.
  if (command === "doctor") {
    if (peerReadFlags(args)) return "allowed"; // no args, or only --json, --full, --color=...
    if (args[0] === "--stale-anchors" && peerReadFlags(args.slice(1))) return "allowed"; // a bounded read-only anchor report
    // --orphans (it can kill) and anything else stay as today.
  }
  if ((command === "upgrade" || command === "restart") && !args.includes("--yes") && args.includes("--dry-run")
    && readFormArgs(args.filter((arg) => arg !== "--dry-run"), { valueFlags: ["--to"] })) return "allowed"; // a preview that applies nothing; --yes stays console
  if (isPeerReadForm(command, args)) return "allowed"; // exact read forms; every mutating neighbour remains below its existing authority gate
  // #2245: the native launchers' own preview arms are pure too, so an agent shell reaches them. Without the preview flag, or with an apply
  // flag beside it, the launcher keeps the class its branch gives it.
  if (native && hasNativePreviewForm(command) && !args.some(hasPeerApplyFlag)
    && (args.includes("--print-command") || args.includes("--dry-run"))) return "allowed";
  if (native || ["pause", "resume"].includes(command)) return "conductor";
  if (command === "board" && args[0] === "import") return "console";
  if (["help", "version", "--version", "completion", "say", "status", "pet", "board", "report", "usage", "turns", "review", "remember", "facts", "check-path"].includes(command)) return "allowed";
  return "console";
}

/** A bare word stays as typed; anything a shell would split or expand is quoted, so the printed line is the argument the form validated. */
const shellArgument = (value: string): string => /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : shellQuote(value);

/**
 * #2245: the preview argv an apply-form refusal names, built from the caller's own arguments: the apply flags are dropped and the form's preview
 * flag is added, so the line is copy-pasteable and complete. An argument that needs quoting keeps its own words (a two-word `--reason`, a JSON
 * value) instead of splitting into extra operands. `undefined` when the command has no preview form, or when the built form would still be
 * refused (an unknown flag, a value torn from its flag), so a refusal never sends an agent to a second refusal.
 */
export function peerPreviewAlternative(command: string, args: readonly string[]): string | undefined {
  const subs = peerPreviewForms[command];
  if (subs === undefined) return undefined;
  const first = args[0];
  const form = subs[first === undefined || first.startsWith("--") ? "" : first];
  if (form === undefined) return undefined;
  const preview = [...args.filter((arg) => !hasPeerApplyFlag(arg)), ...(form.required ?? []).filter((flag) => !args.includes(flag))];
  return isPeerPreviewForm(command, preview) ? `ahub ${[command, ...preview].map(shellArgument).join(" ")}` : undefined;
}

/** No argument text is included: notices and refusal logs must not copy task text or credentials. */
export function cliCommandLabel(command: string, args: readonly string[], catalog?: ProjectAdapterCatalog): string {
  if (command === "roadmap") {
    const sub = args[0] === "--json" ? args[1] : args[0];
    return ["list", "show", "new", "edit", "link", "unlink", "order", "state", "unplaced", "triage", "decompose", "accept", "reject", "import-github", "check", "sync", "export"].includes(sub ?? "") ? `roadmap ${sub}` : "roadmap";
  }
  if (command === "sdlc" && args[0] === "configure") return "sdlc configure";
  if (command === "sdlc" && args[0] === "survey") return ["start", "show"].includes(args[1] ?? "") ? `sdlc survey ${args[1]}` : "sdlc survey";
  if (command === "sdlc" && args[0] === "audit") return ["start", "show"].includes(args[1] ?? "") ? `sdlc audit ${args[1]}` : "sdlc audit";
  if (command === "lineage") return ["show", "link"].includes(args[0] ?? "") ? `lineage ${args[0]}` : "lineage";
  if (command === "guidance") return ["create", "list", "show", "withdraw"].includes(args[0] ?? "") ? `guidance ${args[0]}` : "guidance";
  if (command === "model") return ["list", "set", "clear"].includes(args[0] ?? "") ? `model ${args[0]}` : "model";
  if (isBudgetRenewal(command, args)) return "budget renew";
  if (command === "peer") return args[0] === "takeover" ? "peer takeover" : "peer";
  if (command === "backlog") return ["list", "add", "pull", "pull-ready", "split", "return", "plan", "pin", "undo"].includes(args[0] ?? "") ? `backlog ${args[0]}` : "backlog";
  if (command === "board" && args[0] === "import") return "board import";
  // #508: the registry's two forms are named in the audit and in a refusal, never their operands (a path or a URL can carry a secret).
  if (command === "smoke") return args[0] === "run" ? "smoke run" : "smoke";
  if (command === "broker") return args[0] === "serve" ? "broker serve" : args[0] === "room" && args[1] === "drop" ? "broker room drop" : "broker";
  // #1781: the audit and a refusal name the subcommand only, never a flag value.
  if (command === "releases") return ["list", "prune"].includes(args[0] ?? "") ? `releases ${args[0]}` : "releases";
  if (command === "room" && args[0] === "inbox") return ["show", "done", "discard"].includes(args[1] ?? "") && args[2] && args[2] !== "--json" ? `room inbox ${args[1]}` : "room inbox list";
  if (command === "room") return ["create", "invite", "join", "leave", "revoke", "expose", "resolve", "list", "status"].includes(args[0] ?? "") ? `room ${args[0]}` : "room";
  // #335: a schedule id is config text, so the audit names the subcommand only.
  if (command === "schedule") return ["list", "run", "pause", "resume"].includes(args.find(arg => arg !== "--json") ?? "") ? `schedule ${args.find(arg => arg !== "--json")}` : "schedule";
  // #334: intake names its two subcommands in the audit and a refusal, never the request text (it can carry a secret).
  if (command === "intake") return ["approve", "discard"].includes(args.find(arg => arg !== "--json") ?? "") ? `intake ${args.find(arg => arg !== "--json")}` : "intake";
  // #514b: the audit and a refusal name the subcommand only, never the card id or any text.
  if (command === "capabilities") return "capabilities"; // #445 C1: no argument is ever echoed into the audit
  if (command === "learn") return ["list", "accept", "reject"].includes(args.find(arg => arg !== "--json") ?? "") ? `learn ${args.find(arg => arg !== "--json")}` : "learn";
  if (command === "source") return ["add", "list"].includes(args.find(arg => arg !== "--json") ?? "") ? `source ${args.find(arg => arg !== "--json")}` : "source";
  // #601: a campaign id and a contract path are text the person chose, so the audit names the subcommand only.
  if (command === "study") return ["draft", "revise", "approve", "close", "show", "experiments", "evidence", "check"].includes(args[0] ?? "") ? `study ${args[0]}` : "study";
  if (command === "release") return ["new", "list", "show", "plan", "activate", "freeze", "ship", "drop"].includes(args[0] ?? "") ? `release ${args[0]}` : "release";
  // #1084: `autonomy`, `deliverables` and `usage` were missing from the table below, so a refusal and its audit line named them "unknown". Operands (a flag value, a task id) never reach the label.
  if (command === "autonomy") { const sub = args.find(arg => !arg.startsWith("--")); return sub !== undefined && ["on", "off", "status"].includes(sub) ? `autonomy ${sub}` : "autonomy"; }
  if (command === "usage") return args[0] === "limits" || args[0] === "total" ? `usage ${args[0]}` : "usage";
  if (command === "deliverables") return "deliverables";
  if (command === "title") return "title";
  if (command === "structure") return args[0] === "check" || args[0] === "baseline" ? `structure ${args[0]}` : "structure";
  // #1054: a result id is the hub's, but the audit names the action only, never the id.
  if (command === "results") return ["--read-all", "--unread-last"].find(flag => args.includes(flag))?.slice(2) ? `results ${["--read-all", "--unread-last"].find(flag => args.includes(flag))!.slice(2)}` : args.includes("--read") || args.some(arg => arg.startsWith("--read=")) ? "results read" : "results";
  if (command === "specs") return ["list", "check", "covers", "stamp", "stamp-plan"].includes(args[0] ?? "") ? `specs ${args[0]}` : "specs";
  // #1057: the audit names the subcommand and whether it confirms, never a path, a branch or a fingerprint.
  if (command === "worktrees") return args[0] === "tidy" ? (args.some(arg => arg === "--confirm" || arg.startsWith("--confirm=")) ? "worktrees tidy confirm" : "worktrees tidy") : "worktrees";
  if (!(catalog?.definitionOf(command) ?? builtinCliPolicy(command)) && !["accounts", "launch-line", "upgrade", "restart", "recovery", "recovery-run", "help", "--help", "--version", "version", "completion", "projects", "ui", "manager", "setup", "init", "daemon", "host", "up", "console", "stop", "roles", "models", "say", "queue", "tail", "watch", "budget", "board", "task", "review", "arev", "remember", "ask", "route", "pause", "resume", "permit", "answer", "permission", "results", "settings", "roster", "status", "pet", "logs", "export", "report", "research", "memory", "goal", "bench", "sdlc", "role", "facts", "instruction-hook", "instructed", "check-path", "turns", "undo", "kill", "down", "reset", "doctor", "agents", "source", "releases", "broker", "schedule", "intake", "learn", "study"].includes(command)) return "unknown";
  if (["task", "queue", "budget", "route", "recovery", "models", "projects", "research", "memory", "goal", "bench", "agents", "roster", "settings"].includes(command)) {
    const sub = command === "bench" || command === "memory" || command === "goal" ? args.find((arg) => arg !== "--json") : args[0];
    if (sub && ["propose", "show", "assign", "unassign", "escalate", "review-decide", "cancel", "claim", "label", "list", "add", "resolve", "resume", "set", "execution", "explain", "status", "abort", "dispose", "reattach", "setup", "start", "stop", "remove", "discard", "export", "backfill", "addons", "run", "report", "compare", "search", "graph", "promote", "demote", "forget", "supersede", "dedupe", "decay", "rebuild", "sync", "machine", "import", "suggestions", "confirm", "reject", "new", "link", "state", "done", "take", "trust"].includes(sub)) return `${command} ${sub}`;
  }
  return (/^[a-z][a-z0-9-]*$/.test(command) && !/\s/.test(command)) || ["--help", "--version"].includes(command) ? command : "unknown";
}

/**
 * #711: a hub refusal that only the person or the task's own reviewer could have avoided ("only its reviewer (user) or the console user can do that",
 * "only the person may ..."). The wording is the hub's, so this reads it and never invents it: anything else gets no extra line.
 */
// used-by: test/console-review.test.ts
export const personOnlyRefusal = (error: string): boolean => /\bonly\b[^.]*\b(?:console user|the person)\b/i.test(error);

/**
 * #711: the extra stderr line for an agent shell that was refused something only the person may do. The refusal itself and the authority are unchanged: this only
 * says why the shell was treated as an agent and where to act as the person. `undefined` for the console identity and for any refusal that is not person-only.
 */
export function agentShellCause(identity: CliIdentity, error: string, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  if (identity.role !== "tools" || !personOnlyRefusal(error)) return undefined;
  const markers = ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"].filter(name => env[name] !== undefined);
  const set = markers.length ? `${markers.join(" and ")} ${markers.length === 1 ? "is" : "are"} set` : "an agent marker is set";
  const task = /\btask #(\d+)\b/.exec(error)?.[1];
  return `This shell runs as agent "${identity.peer}" (${set}), not as you. Run the command in your own terminal, or use the ahub console: ${task ? `Tasks, select #${task}, r` : "Tasks, select the task, r"}.`;
}

export function peerCommandRefusal(peer: string, command: string, env: Readonly<Record<string, string | undefined>> = process.env, preview?: string): string {
  const markers = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "AGENTHUB_PEER_ID", "CODEX_THREAD_ID"].filter(name => env[name] !== undefined);
  return `${peer} cannot run ahub ${command}; ${OPERATIONAL_PERSON_GUIDANCE}. Refused because inherited agent markers${markers.length ? ` (${markers.join(", ")})` : ""} identify this shell as an agent. A ! command in an agent session runs as that agent; use a separate terminal outside the agent session${preview ? `. The preview form applies nothing and is allowed: ${preview}` : ""}`;
}
