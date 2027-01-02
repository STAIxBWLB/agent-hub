import { CONVERSATION_ROUTE } from "./envelope.ts";
import { parseArevArgs } from "./arev-command.ts";
import type { SettingDef } from "./settings.ts";
import type { InstructedTaskOperation } from "./instructed-exact.ts";

/**
 * Existing live registry rows only. A new registry key never inherits conductor authority from a prefix.
 * #933: every live config key outside the person's group. The registry's groups cannot tell spending from operations
 * (`tasks.wip_limits.*`, `tasks.wip_default`, `tasks.auto_pull` and `tasks.queue_backpressure.*` decide how much work the hub hands out unattended,
 * and an agent never turns auto pull on), and Permissions, Roles and Start are trust or not live, so the list stays explicit.
 */
// used-by: test/conductor-operations.test.ts
export const CONDUCTOR_SETTING_KEYS = [
  "task_sweep.enabled", "task_sweep.auto_reassign", "task_sweep.no_writes_turns", "task_sweep.interval_s",
  "task_sweep.unaccepted_min", "task_sweep.idle_min", "task_sweep.review_min", "task_sweep.ready_min", "task_sweep.ladder_min",
  "snapshots.enabled", "research.enabled", "approvals.notify",
  "tasks.escalate_after",
] as const;
const settingKeys: ReadonlySet<string> = new Set(CONDUCTOR_SETTING_KEYS);
export const operationalSettingKey = (value: unknown): value is string => typeof value === "string" && settingKeys.has(value);

/** Host registry identity must still match the exact live data leaf. This is policy, never proof of the caller's role. */
export function operationalSetting(def: Pick<SettingDef,"key"|"path"|"applies"|"store"|"locked">): boolean {
  return !def.locked && def.applies==="live" && def.store==="config" && def.path.join(".")===def.key && operationalSettingKey(def.key);
}

const rosterPeer = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(value);

/** `roster.<peer>` by the key alone: the settings CLI previews a form from argv, before any registry definition is in hand. */
export const operationalRosterSettingKey = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("roster.") && rosterPeer(value.slice("roster.".length));

/** Roster participation uses its existing lifecycle-aware write, independently of generic settings set. */
export function operationalRosterSetting(def: Pick<SettingDef,"key"|"path"|"applies"|"store"|"locked"|"group">): boolean {
  return !def.locked && def.group==="Roster" && def.applies==="live" && def.store==="config"
    && def.path.length===2 && def.path[0]==="roster" && rosterPeer(def.path[1])
    && def.key===`roster.${def.path[1]}`;
}

const CONDUCTOR_LOCAL_ACTIONS = ["doctor orphans kill","logs","export"] as const;
type ConductorLocalAction = typeof CONDUCTOR_LOCAL_ACTIONS[number];
const conductorLocalAction = (value:unknown): value is ConductorLocalAction => typeof value==="string" && (CONDUCTOR_LOCAL_ACTIONS as readonly string[]).includes(value);
/** Daemon-authorized labels. Recovery labels pass the initial role check, then require their separate per-operation proof. */
export const CONDUCTOR_DAEMON_OPERATIONS = ["roster add","roster remove","stop","queue show","queue resolve","queue discard","settings set","doctor orphans kill","logs","export",
  "sdlc configure","release list","arev",
  "board import","intake approve","schedule run","schedule pause","schedule resume","goal link","task unassign","task handoff","task handoff sync","roadmap sync","roadmap export","guidance probe register","guidance probe start","guidance probe show","guidance probe receipts","guidance probe cancel","restart","upgrade","recovery resume","recovery abort","sdlc survey start","sdlc survey show","sdlc audit start","sdlc audit show",
  // #2252: the backlog decisions the configured conductor runs as the person's delegate. `backlog list|groom|add` stay the person's, and so do
  // `backlog pin` (only the person plans pinned work) and `backlog person` (#1176 keeps the person-run mark the person's): a conductor can never
  // complete either, so each keeps its console guidance instead of an admission that would end in a domain refusal.
  "backlog plan","backlog pull","backlog pull-ready","backlog split","backlog return","backlog undo"] as const;
/**
 * #933: forms whose effect runs in the CLI process itself (local files). The daemon admits and audits them once at the handshake (`admit`),
 * after the CLI has validated their arguments. Recovery-bearing restart/upgrade forms use the separate source-issued continuation proof.
 * Exact goal writes stay inside instruction_execute under a live receipt (#2321).
 * The independent conductor goal_link route retains its own admission and peer attribution.
 */
// used-by: test/console-class-933.test.ts
export const CONDUCTOR_LOCAL_OPERATIONS = ["research backfill","bench run","source add"] as const;
type ConductorOperation = typeof CONDUCTOR_DAEMON_OPERATIONS[number] | typeof CONDUCTOR_LOCAL_OPERATIONS[number];
export const conductorLocalOperation = (value:unknown): boolean => typeof value==="string" && (CONDUCTOR_LOCAL_OPERATIONS as readonly string[]).includes(value);

function operationalDisplayArgument(arg: string): boolean {
  return arg === "--json" || arg === "--verbose" || arg.startsWith("--color=");
}

function recoveryConductorAction(args: readonly string[]): "resume" | "abort" | undefined {
  const words = args.filter(arg => !operationalDisplayArgument(arg));
  const action = words[0];
  if (action !== "resume" && action !== "abort") return undefined;
  const tail = words.slice(1);
  if (tail.length > 1 || tail.some(arg => arg.startsWith("-"))) return undefined;
  return action;
}

/** #2531 identifies an exact request. The CLI and daemon prove the project and caller separately. */
function restartOrUpgrade(command: string, args: readonly string[]): "restart" | "upgrade" | undefined {
  const words = args.filter(arg => !operationalDisplayArgument(arg));
  if (words.includes("--dry-run")) return undefined;
  if (command === "restart") return words.length === 1 && words[0] === "--yes" ? "restart" : undefined;
  if (command !== "upgrade" || words.length !== 3) return undefined;
  if (words[0] === "--yes" && words[1] === "--to" && !words[2]!.startsWith("-")) return "upgrade";
  if (words[0] === "--to" && !words[1]!.startsWith("-") && words[2] === "--yes") return "upgrade";
  return undefined;
}

/** #2252: the backlog decisions, in the one clause that admits them. `list`, `groom`, `add`, `pin` and `person` stay the person's. */
const CONDUCTOR_BACKLOG_FORMS = ["plan","pull","pull-ready","split","return","undo"] as const;
const conductorBacklogForm = (value:unknown): value is typeof CONDUCTOR_BACKLOG_FORMS[number] => typeof value==="string" && (CONDUCTOR_BACKLOG_FORMS as readonly string[]).includes(value);

/** Select the closed command family; the existing command parser still validates all arguments before effects. */
export function conductorOperation(command:string,args:readonly string[]): ConductorOperation | undefined {
  const words=args.filter(arg=>!arg.startsWith("--"));
  const sub=words[0];
  if (command === "arev" && parseArevArgs(args)) return "arev";
  if (command === "release" && sub === "list" && words.length === 1 && args.every(a => a === "list" || a === "--json" || a === "--ascii" || /^--color=(auto|always|never)$/.test(a))) return "release list";
  if (command === "roadmap" && args.includes("--apply") && (sub === "sync" || sub === "export")) return `roadmap ${sub}`;
  if (command === "sdlc" && args[0] === "survey" && (args[1] === "start" || args[1] === "show")) return `sdlc survey ${args[1]}`;
  if (command === "sdlc" && args[0] === "audit" && (args[1] === "start" || args[1] === "show")) return `sdlc audit ${args[1]}`;
  if (command === "restart" || command === "upgrade") return restartOrUpgrade(command, args);
  if (command === "sdlc" && args[0] === "configure") return "sdlc configure";
  if (command === "recovery") {
    const action = recoveryConductorAction(args);
    return action ? `recovery ${action}` : undefined;
  }
  if (command==="roster" && (sub==="add" || sub==="remove")) return `roster ${sub}`;
  if (command==="stop" && args.length===1 && /^[a-z][a-z0-9-]{0,31}$/.test(args[0]!)) return "stop";
  if (command==="queue" && (sub==="show" || sub==="resolve" || sub==="discard")) return `queue ${sub}`;
  if (command==="task" && sub==="unassign") return "task unassign";
  // An explicit --list is a read. Bare handoff has no effect and fails usage.
  if (command==="task" && sub==="handoff") return args.includes("--sync") ? "task handoff sync" : args.length===1 || args.includes("--list") ? undefined : "task handoff";
  if (command==="doctor" && args.includes("--orphans") && args.includes("--kill")) return "doctor orphans kill";
  if (command==="logs" || command==="export") return command;
  if (command==="settings" && sub==="set" && operationalSettingKey(words[1])) return "settings set";
  // #933: operational forms the person no longer has to run; recovery-bearing forms above use their own proof.
  if (command==="board" && args[0]==="import") return "board import";
  if (command==="research" && args[0]==="backfill") return "research backfill";
  if (command==="bench" && args.find(arg=>arg!=="--json")==="run") return "bench run";
  if (command==="source" && sub==="add") return "source add";
  if (command==="intake" && sub==="approve" && words.length===2) return "intake approve";
  if (command==="schedule" && (sub==="run" || sub==="pause" || sub==="resume")) return `schedule ${sub}`;
  if (command==="goal" && args.find(arg=>arg!=="--json")==="link") return "goal link";
  if (command === "guidance" && args[0] === "probe") {
    switch (args[1]) {
      case "register": return "guidance probe register";
      case "start": return "guidance probe start";
      case "show": return "guidance probe show";
      case "receipts": return "guidance probe receipts";
      case "cancel": return "guidance probe cancel";
    }
  }
  // #2252: the conductor may decide backlog work as the person's delegate. The decision still records the conductor as its actor.
  if (command === "backlog" && conductorBacklogForm(sub)) return `backlog ${sub}`;
  return undefined;
}


/** Only a failed conductor/operational authority fence carries this marker, never an ordinary operation error. */
export class OperationalAuthorityError extends Error {
  readonly code = "AHUB_OPERATIONAL_AUTHORITY";
  constructor(message:string,readonly scope:"conductor"|"person"|"operational"="operational") { super(message); }
}

export const OPERATIONAL_PERSON_GUIDANCE="the person runs it in ahub console or a terminal";
export function operationalRefusal(peer:string,command:string):string {
  if (command === "task handoff" || command === "task handoff sync")
    return CONVERSATION_ROUTE + " " + peer + " cannot run ahub " + command + ". This operation requires the explicit conductor role. If unavailable, ask the person to run it in a terminal.";
  return `${peer} cannot run ahub ${command}; ${OPERATIONAL_PERSON_GUIDANCE}; this operation requires the explicit conductor role`;
}
/** #2252: only these parsed transcript operations may pass the native own-task classification.
 * Keep them out of CONDUCTOR_TASK_OPS. A raw control request cannot supply this authority. */
export function instructedOwnerOperation(operation: InstructedTaskOperation | undefined): boolean {
  return operation?.op === "cancel" || operation?.op === "label";
}

/**
 * #933: the console task ops the conductor may now run, by audit label. The daemon admits each through `admitOperational` before Tasks sees it.
 * #2252: `backlog_pull` and `backlog_return` are the bare `ahub backlog pull|return <id>` forms; the `hub_backlog_*` names are the tool ops the
 * same CLI form sends. Only the configured conductor is admitted for the seven entries in `CONDUCTOR_BACKLOG_OPS`; every other tools caller
 * reaches Tasks untouched, where `backlogAuthority` still admits the task's effective planner and refuses everyone else. `backlog pin`
 * and `backlog person` send `hub_backlog_plan` too, and that op is admitted: Tasks refuses a pinned or person-run write from every agent, so each
 * such form is kept out at `conductorOperation` and keeps its console guidance instead.
 */
export const CONDUCTOR_TASK_OPS: Readonly<Record<string,ConductorOperation>> = {arev:"arev",github_import:"board import",intake_approve:"intake approve",schedule_run:"schedule run",schedule_pause:"schedule pause",schedule_resume:"schedule resume",task_unassign:"task unassign",roadmap_sync_apply:"roadmap sync",roadmap_export_apply:"roadmap export",
  backlog_pull:"backlog pull",backlog_return:"backlog return",hub_backlog_plan:"backlog plan",hub_backlog_pull:"backlog pull-ready",hub_backlog_split:"backlog split",hub_backlog_undo:"backlog undo",hub_backlog_return_untouched:"backlog return"};
/**
 * #2252: the `CONDUCTOR_TASK_OPS` entries whose authority is not the conductor's alone. These keep the pre-#2252 route for everyone else: the
 * person and the task's effective planner still run them through Tasks, so the daemon admits only the configured conductor up front and lets
 * every other tools caller fall through to the dispatch that applies `backlogAuthority`.
 */
export const CONDUCTOR_BACKLOG_OPS: readonly string[] = ["backlog_pull","backlog_return","hub_backlog_plan","hub_backlog_pull","hub_backlog_split","hub_backlog_undo","hub_backlog_return_untouched"];
/** Fixed labels only; refused requests never put argument text in the audit. */
export function operationalRequestLabel(value:unknown):string|undefined {
  if(!value || typeof value!=="object" || Array.isArray(value))return undefined;
  const message=value as Record<string,unknown>;
  if(message.t==="conductor_operational") {
    if(message.op==="authorize")return typeof message.command==="string" && (CONDUCTOR_DAEMON_OPERATIONS as readonly string[]).includes(message.command)?message.command:"unknown";
    if(message.op==="admit")return conductorLocalOperation(message.command)?message.command as string:"unknown";
    return message.op==="orphans"?"doctor orphans kill":message.op==="logs"||message.op==="export"?message.op:"unknown";
  }
  if(message.t==="peer_stop")return "stop";
  if(message.t === "sdlc" && message.op === "configure") return "sdlc configure";
  if(message.t==="sdlc" && (message.op==="survey-start"||message.op==="survey-show"))return message.op==="survey-start"?"sdlc survey start":"sdlc survey show";
  if(message.t==="sdlc" && (message.op==="audit-start"||message.op==="audit-show"))return message.op==="audit-start"?"sdlc audit start":"sdlc audit show";
  if(message.t==="task" && message.op==="release_list")return "release list";
  if(message.t==="goal_link")return "goal link";
  // Audit labels alone never confer access. A raw task tool keeps its independent planner/console checks.
  if(message.t==="task" && message.op==="hub_task_handoff")return "task handoff";
  if(message.t==="task" && message.op==="hub_task_handoff_sync")return "task handoff sync";
  if(message.t==="task" && typeof message.op==="string" && Object.hasOwn(CONDUCTOR_TASK_OPS,message.op))return CONDUCTOR_TASK_OPS[message.op];
  if (typeof message.t === "string" && message.t.startsWith("guidance_probe_")) {
    const operation = message.t.slice("guidance_probe_".length);
    return ["register", "start", "show", "receipts", "cancel"].includes(operation) ? `guidance probe ${operation}` : undefined;
  }
  if(message.t==="queue" && typeof message.op==="string" && ["show","resolve","discard"].includes(message.op))return `queue ${message.op}`;
  if(message.t==="settings_set"||message.t==="settings_preview")return "settings set";
  return undefined;
}
