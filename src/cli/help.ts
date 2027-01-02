import type { AdapterDefinition } from "../adapters/registry.ts";
import { compareNativeRank, NATIVE_CLI_HELP } from "../adapters/definitions/native-help.ts";
import { VERSION } from "../version.ts";
import { ROADMAP_FORMS } from "./roadmap-usage.ts";
import { ACTION_POLICY_SETUP_HELP, ACTION_POLICY_SETUP_USAGE } from "./setup-action-policy.ts";
import { paint, wrap, Report as LayoutReport, type Span } from "./report-layout.ts";

/** One usage form of `ahub help`: the usage starts with `ahub <command>`, alternatives joined by `|`. */
interface HelpEntry { section: string; usage: string; description: string; /** #1504: the overview row of a native agent, from the third element of its definition's `cli.usage` entry; never a table in this file that names a peer. */ summary?: string }

/** #1405: one source for the probe usage, read by `ahub help` and by the refusal of a malformed probe command. */
// used-by: test/guidance-probe-usage.test.ts
export const GUIDANCE_PROBE_USAGE = {
  register: "register --file <json> [--json]",
  start: "start --id <hash> --revision <n> [--variant <variant-id>] [--json]",
  show: "show --id <hash> [--json]",
  receipts: "receipts --id <hash> [--json]",
  cancel: "cancel --id <hash> --revision <n> [--json]",
} as const;
/** What to print when `ahub guidance probe ...` did not parse: the typed subcommand's own usage, or all five for an unknown one. */
export function guidanceProbeUsage(args: readonly string[]): string {
  const typed = args[1], known = typed !== undefined && Object.hasOwn(GUIDANCE_PROBE_USAGE, typed);
  const forms = known ? [GUIDANCE_PROBE_USAGE[typed as keyof typeof GUIDANCE_PROBE_USAGE]] : Object.values(GUIDANCE_PROBE_USAGE);
  const id = known && typed === "register" ? "" : " HASH is the 64-character probe id that ahub guidance probe register printed; no command lists probes.";
  return `${known ? `ahub guidance probe ${typed} has a missing or malformed argument` : "unknown guidance probe command"}; usage: ${forms.map(form => `ahub guidance probe ${form}`).join(" | ")}.${id}`;
}

const SECTIONS: [string, [usage: string, description: string][]][] = [
  ["Projects", [
    ["ahub specs list [--json] | check [--require-fresh] [--base <ref>] [--json] | covers <file...> | stamp <id-or-document...> [--yes] | stamp-plan <id-or-document...> | stamp --apply <digest> <id-or-document...>", "inspect specs offline. Check exits 1 on errors or required freshness failures. Ordinary stamp is person only. It writes in a terminal after confirmation or --yes. Preview with stamp-plan. Only the unique managed Claude conductor can apply a directly confirmed /agent-hub:ahub run specs stamp --apply instruction. Covered paths with uncommitted changes block stamping"],
    ["ahub worktrees [--json] | tidy [--json] | tidy --confirm <fingerprint> [--json]", "list live and settled worktrees; preview what is safe to remove; `--confirm` (the person only) runs git worktree remove and git branch -d, never forced"],
    ["ahub --project <path|id> <command>", "select a repository or worktree explicitly"],
    ["ahub projects [--json] [--full] [--color=auto|always|never]", "list registered projects and live status"],
    ["ahub projects move <old-id|old-root> <new-root> [--state <dir>] [--confirm <fingerprint>]", "re-key a moved project after previewing; stop all affected hubs first"],
    ["ahub projects remove <id>", "forget a stopped registration (keeps project files)"],
    [`ahub setup [--yes] [--agents <a,b|none>] [--research|--no-research] | --undo [--yes] | ${ACTION_POLICY_SETUP_USAGE} [--yes]`, `Update the channel plugin and project-neutral hook in active Claude homes, preserving other settings. Choose agents for ahub up once (--yes keeps the choice or claude,codex). Only explicit research flags change its default. Install hub skills in detected hosts, register the acon plugin for its next start and run doctor. --undo alone removes only unmodified hub skill trees after confirmation or --yes. Use --action-policy-enabled separately to ${ACTION_POLICY_SETUP_HELP}.`],
    ["ahub init [--profile dev|research|writing|general|<pack>] [--agents <a,b,...|none>] [--sdlc off|advise|enforce] [--required-checks <a,b,...>] [--coordination advisory|turn-free] [--memory|--no-memory] [--research|--no-research] [--snapshots|--no-snapshots] [--pi|--no-pi] [--specs|--no-specs] [--alean|--no-alean] [--arev|--no-arev] [--spec-review off|report|require] [--conductor <peer>|none] [--planner <a,b,...>] [--reviewer <a,b,...>|person] [--track-config|--no-track-config] [--no-jcode-home] [--autonomy inherit|off] [--shadow] [--release-guard] [--yes] [--dry-run [--json]]", "Refresh managed AGENTS.md instructions even without flags and remove the legacy CLAUDE.md block. Flags select which existing settings to change. Use a shipped pack (writing-pack, analysis, ops) or .agenthub/roles/<name>.pack.json. Preview old -> new with --dry-run. --dry-run --json returns a change array or an object with changes plus settings, actionPolicy or both. New projects inherit trusted machine defaults for start.agents, autonomy, research and action_policy.enabled into config.local.json. --agents sets start.agents (none starts no agent), --research sets research.enabled (otherwise the setup choice or off) and --autonomy off skips autonomy inheritance. --sdlc sets sdlc.toml mode (off leaves a new project without this file). Advise and enforce discover CI checks unless --required-checks overrides them. Enforce needs names. --coordination, --memory, --snapshots and --pi set config.json keys. --specs and --spec-review control design specs. --alean and --arev enable separate AGENTS.md guides via tools.<tool>.enabled (default off). --no-alean and --no-arev remove them. Resolve conflicting config.local.json keys first. Guided init reports tool detection. Enabling a missing tool suggests asuite install <tool>. --track-config makes config.json, routing.toml (except machine endpoints) and sdlc.toml visible to Git, adding .gitignore exceptions for a project at the repository root. Init refuses if a required file stays ignored. --no-track-config adds ignore rules. In a new project a person at a terminal without setting flags or --yes is asked each setting in turn with its default in brackets, then confirms the plan. N, Ctrl-C and Ctrl-D write nothing. A peer, a live test, a pipe and --dry-run are never asked. --yes takes defaults. Role flags preserve implementers and verifiers. Ineligible role choices fail before any write. --conductor none leaves the person conducting from ahub console. --reviewer person clears audit-only reviewers. AREV reviews submissions and the person can override via hub_review. Executables, secrets, models and permissions stay file edits. --no-jcode-home skips Jcode home setup for this run only. Set jcode_home_auto to false in config.local.json for future starts."],
    ["ahub --live-test [--project <path|id>] <command> [args...]", "user-authorized operational console delegation; ordinary calls retain peer identity; person-authored content refuses"],
    ["ahub help [command [--ascii]]", "this help, or one command's entries; also --help and -h"],
    ["ahub version | --version", "print the installed version"],
    ["ahub instructed run [<operation> <args...>]", "with a confirmed managed Claude receipt, run the person's exact command with no arguments or a supported intent command with arguments; unsafe or unclassified forms stay closed"],
    ["ahub instruction-hook", "internal Claude prompt and Stop hook; pending evidence grants no authority"],
    ["ahub completion zsh|bash|fish", "print a shell completion script; its candidates come from these help entries"],
  ]],
  ["Daemon and runtime", [
    ["ahub up [--unattended] [--no-console] [--no-agents] [--wait <seconds>] [--json]", "start the daemon, then ask it to start this project's default agents (start.agents, claude and codex unless chosen at setup; one line each, a refusal names the manual command; --no-agents skips them), wait up to --wait seconds (default 15, at most 600) for the started agents to attach and print a Hub check, one line per agent (a started agent still not attached is pending, a refused one shows its refusal and next step; --json prints one JSON document and does not enter the console), then enter console in an interactive terminal"],
    ["ahub console [--panels] [--color=auto|always|never]", "enter the human console; P cycles built-in pet characters/off; exiting leaves the daemon running"],
    ["ahub console --no-pet", "turn off attention for this session; combines with --panels and --color"],
    ["ahub pet [--short]", "read attention without connecting; --short prints ahub!N only when action is needed"],
    ["ahub pet --window [--close]", "retired floating-window options: run acon ui and open Mini"],
    ["ahub pet --palette <blue|teal|violet|ochre>", "retired floating-window option: run acon ui and open Mini"],
    ["ahub sdlc status [--all] [task] | explain <task> [--json] [--color=auto|always|never] | export <task> | record <task> <receipt-json>", "read head-bound lifecycle gates and the next actor/action; status (without --all) and explain are open to any agent as a public view (private tasks stay stubs; --all is console only), export is person only and record is the person's or, on the person's instruction, the configured conductor's; export stays JSON"],
    ["ahub sdlc check [--json] [--color=auto|always|never]", "read-only audit of the lifecycle setup (config, roles, required checks, bindings, roadmap hygiene); each warning names its cause and next command; exit 1 only when a row fails; `ahub doctor` shows the offline sdlc row (#1856)"],
    ["ahub sdlc sync [--write-roadmap] [--close-settled-issues] [--json] [--color=auto|always|never] | sync <same flags> --apply --confirm <fingerprint> [--json] [--color=auto|always|never]", "From your own terminal, preview issue links, PR and head bindings and merged-PR adoption. Apply with the same flags and 64-hex fingerprint. Drift blocks writes. --write-roadmap refreshes tracked files. --close-settled-issues needs roadmap apply authority, approved tasks at merged PRs and no open item in the issue body."],
    ["ahub sdlc queue <owner/repo> | release <owner/repo> [live-issue...] [--json] [--color=auto|always|never]", "read-only merge and release evidence; open to any agent as public readback of the checkout's repositories, never an authorization"],
    ["ahub sdlc survey start [--focus bugs|tests|debt|deps|dx|docs] [--json] [--color=auto|always|never]", "person or current conductor: file one read-only planner survey at a pinned source ref; only explicitly vetted findings produce backlog cards"],
    ["ahub sdlc survey show <task> [--json] [--color=auto|always|never]", "read findings and their vet decisions; unchanged or unknown prior rejections remain rejected before, and reconsideration needs an explicit vetted reason"],
    ["ahub sdlc audit start [--profile quick|standard] [--since <ref>] [--auditor <peer>] [--json] [--color=auto|always|never]", "file one read-only security audit task and seed its coverage ledger from [security] in sdlc.toml (person or current conductor; defaults to the configured conductor as auditor)"],
    ["ahub sdlc audit show [<audit>] [--json] [--color=auto|always|never]", "the newest (or named) audit: source, coverage counts by unit state, each unit and finding; open important finding details are shown to the person only"],
    ["ahub sdlc adopt-merge <task> --pr <n>", "record an already merged PR at the task's recorded head with green required checks and no open Important finding; approve and release dependents (person or current conductor)"],
    ["ahub sdlc merge <task> [--dry-run] [--json] [--color=auto|always|never]", "guarded squash merge of an approved task at its approved head after every gate is re-read; follows sdlc.toml auto_merge (off, dry-run, on); --dry-run only reports and any agent session may run it, while applying is the person's or the current conductor's"],
    ["ahub sdlc authorize-release <version> [--json] [--color=auto|always|never]", "approve this daemon checkout commit, configured version source and docs policy (person or unique configured conductor on the person's explicit release instruction naming the release, under the managed AGENTS.md rule; hub/task/review/file/peer relays never qualify; restart revokes)"],
    ["ahub sdlc configure [--mode off|advise] [--required-checks names] [--json] [--color=auto|always|never]", "Give --mode, --required-checks or both. Changes take effect after restart. The person or the unique conductor on the person's direct instruction can save these values. Enforce and other fields remain person-only. No release consent."],
    ["ahub sdlc release-guard -- <literal git push|gh release create|npm publish argv>", "read-only authorization preflight; init --release-guard installs the tag pre-push hook"],
    ["ahub sdlc release-guard-hook <remote-name> <remote-url>", "internal pre-push readback; validates version tags and forwards exact stdin on success"],
    ["ahub sdlc accept <task> --issue <n> [--repo owner/repo]", "accept the task's spec issue at its current body; prints the read-back state first and proceeds in every state; build entry needs it in enforce (person, or the configured conductor on the person's instruction)"],
    ["ahub sdlc readback start <task> [--json] [--color=auto|always|never]", "From your own terminal, ask an eligible reviewer other than the proposer to restate the spec issue once per body edit."],
    ["ahub sdlc readback show <task> [--json] [--color=auto|always|never]", "From your own terminal, read the report, missing default-branch paths or pending request."],
    ["ahub sdlc accept-departure <task> <head> <reason...>", "accept current plan departures on that exact PR head (person, or the configured conductor on the person's instruction)"],
    ["ahub sdlc plan-review <task> <revision> <reason...> [--review full|delta|none --reviewers <n>] [--ci full|focused|reuse]", "record planner review, scope and host-read issue metadata (person, or the configured conductor on the person's instruction)"],
    ["ahub sdlc train report <release-id> | train configure <release-id> <revision> <configuration-json> | train cut <release-id> <revision>", "plan a release and freeze its approved scope after resource/quota admission (mutations: person, or the configured conductor on the person's instruction)"],
    ["ahub sdlc release-assign <task> <revision> <release-id|none> <reason...>", "assign approved/in-flight work without changing execution (person, or the configured conductor on the person's instruction)"],
    ["ahub sdlc costs [owner/repo] [--json] [--color=auto|always|never]", "read bounded planner cost metrics for linked merged PRs"],
    ["ahub sdlc metrics [--since <YYYY-MM-DD|ISO time>] [--json] [--color=auto|always|never]", "Read metrics and control bands in your own terminal. Planners use hub_sdlc_metrics."],
    ["ahub backlog groom | return <task> <revision> <reason...> [--reserved <peer> | --unreserve] [--json] [--color=auto|always|never]", "read grooming findings or return accepted untouched work to backlog (groom: person; return: person or the configured conductor; a planner uses hub_planner_groom and hub_backlog_return_untouched); --reserved names the peer the card is reserved for as it goes back, --unreserve clears the reservation (a person's reservation needs the person)"],
    ["ahub status [--json] [--full] [--verbose] [--ascii] [--color=auto|always|never]", "is the hub OK, and what to do next: an Attention list (each item with its next command), then the hub, peers and tasks; --verbose or --full prints every detail (model backends, specs, queue pressure, schedules, per-peer notes)"],
    ["ahub status --all [--json] [--color=auto|always|never]", "show every registered project"],
    ["ahub launch-line <kind> --json [--exec <absolute-path|self>] [--command <launch command> | -- <launch arguments>]", "person: print a Claude or Codex terminal join command (keeping the launch arguments, or those of a plain launch command, never expanded) and project environment for a running hub; start nothing"],
    ["ahub logs [-f]", "person: last 100 hub.log lines (-f starts at 10); conductor: bounded public lines and follow while authority remains"],
    ["ahub doctor [--json] [--full] [--ascii] [--color=auto|always|never]", "Check tools, daemon, plugin, gateway, models, memory and capture setup, runtime pruning, config tracking, offline SDLC, pull bridge registration and installed skills. Compare file role candidates. For active holders use ahub roles. Warn on unrouted implementers or outdated CLI or plugin. Failed checks exit 1, including with --json."],
    ["ahub doctor --preview-managed-routes <project-dir>... [--json]", "read the effective pins and dot selections offline"],
    ["ahub doctor --remove-gateway-pin <project-dir>...", "person only: back up config.local.json and remove only omniroute.urls from each project"],
    ["ahub doctor --stale-anchors [--json]", "read-only bounded report of public memory symbol anchors at current HEAD; private or unavailable evidence stays unknown"],
    ["ahub doctor --orphans [--kill] [--json] [--color=auto|always|never]", "Agent previews skip PID checks. A person checks all missing-root registrations and can stop matching daemons with --kill. A conductor can stop only its own verified orphan."],
    ["ahub accounts import --from orca", "person only: print an `accounts` block for config.local.json from `orca account list --json`, labels only, nothing written"],
    ["ahub agents [--json]", "show each gated agent CLI's installed version and verdict (verified, in-line, trusted, refused or unknown)"],
    ["ahub agents install pi [<version>]", "person only: pin a verified Pi release in the hub home, newest verified by default"],
    ["ahub agents --latest [--json]", "person only, reads the network: say, for each refused or trusted agent CLI, which release verifies the version installed here, read from the newest published release's compat.json (advice only, writes nothing, admits nothing; the hub never reads the network for it)"],
    ["ahub agents trust <id> <version> [--revoke]", "accept an untested agent CLI version on this machine (person only; runtime proofs still run)"],
    ["ahub agents presets [--json]", "Person only. Show installed CLI versions and verification status. A fresh-only receipt leaves the preset untested and resume unverified."],
    ["ahub agents add <preset> [--as <kind>] [--pull]", "person only: write the preset's headless launch line as a configured kind into the untracked .agenthub/config.local.json; with --pull write a pull kind (the CLI in your own terminal, owns no task) and print the command that registers the hub bridge in that CLI. Refuses an existing kind, a missing executable or, without --pull, a preset with no launch line"],
    ["ahub <kind> [--print-command | --dry-run] [args...]", "Any agent may preview a configured pull launch as JSON. Only the person starts its CLI in a terminal. The hub must have loaded and rostered the kind. Extra arguments pass through."],
    ["ahub kill", "stop this project's hub"],
    ["ahub down", "stop this project's hub, the counterpart of ahub up (same as ahub kill)"],
    ["ahub reset [--all] [--yes]", "list, then with --yes stop the hub and discard every queued and needs_review delivery, clear holds and pauses and drop session pointers; --all archives only this checkout's .agenthub/state under .agenthub/archive"],
    ["ahub restart [--dry-run] [--yes] [--json] [--verbose] [--color=auto|always|never]", "Recover this project's runtime. --json without --yes only previews the plan. A conductor needs same-project continuation proof from the source to apply."],
    ["ahub upgrade [--project <path|id> | --all-stopped] [--to <version>] [--recreate] [--dry-run] [--yes] [--json] [--verbose] [--color=auto|always|never]", "Upgrade the current or selected project. --json without --yes only previews the plan. Interactive review and dry-run default to latest. --yes requires --to <exact-version>. Only the person can retarget a stopped project. It stays stopped. --all-stopped conflicts with --project, skips running projects and exits nonzero for failed retargets. --recreate skips the option to keep attached sessions. A running project may still reconnect or block. Piped apply waits and exits nonzero unless recovery completes. A conductor needs same-project proof and can hand off to a verified newer coordinator after repeated source checks. Update the global CLI and plugin separately."],
    ["ahub recovery [status|resume|abort] [<operation-id>] [--json] [--color=auto|always|never]", "Bare recovery opens the interactive screen. For JSON, pipes or an id specify status, resume or abort. The default is this project's hold or a legacy machine hold. A conductor needs fresh proof to continue a supported operation it initiated."],
    ["ahub recovery reattach <operation-id> codex|claude|pi", "person only. Repair a blocked peer using its recorded session. Named instances also qualify. This leaves the rest for recovery resume."],
    ["ahub recovery dispose [<operation-id>] --fresh-session <peer> --reason <text> [--json]", "For an eligible failed Claude or Codex restoration, record session loss and resume recovery with a new session."],
    ["ahub recovery dispose [<operation-id>] --stop-and-archive --reason <text> [--json]", "end a partial operation: stop its own targets, archive its snapshot and release the lock; the upgrade is abandoned, not completed"],
    ["ahub daemon [--unattended]", "internal: the detached hub process that ahub up or the dashboard manager starts"],
    ["ahub host --runtime <root> [--add-current] [--unattended]", "internal: the host process several projects of one runtime share when their config sets host.shared (off by default)"],
    ["ahub recovery-run <operation-id>", "internal: a detached runner; conductor use is limited to the captured operation continuation, not a general command"],
  ]],
  ["Agents", [
    ["ahub <configured-kind> [--mode headless] [--as <instance>] [--session-id <id>] [--print-command | --dry-run]", "Start a trusted config.local.json ACP kind. Previews withhold native argv. External module instances need a person. Configured print permits only --mode headless and at most one preview flag."],
    ["ahub role list [--group <group>] | show <id>", "read bounded catalog guidance with layer and content hash"],
    ["ahub role assign <peer> <id> | clear <peer> [<id>]", "person only: add or clear catalog guidance, applied at the next peer start"],
    ["ahub stop <peer>", "person or configured conductor: stop a hub-owned headless peer; end TUI agents in their terminals"],
    ["ahub peer takeover <peer> [standby-id] [--json] [--color=auto|always|never]", "person only: detach the attached session without stopping its process and request that the selected standby session attach; ahub status shows standby identities"],
    ["ahub models status [--json] [--color=auto|always|never]", "inspect local model state as labelled fields"],
    ["ahub models setup|start [--json] [--color=auto|always|never] | stop", "Start and Ollama setup report model state. Native MLX setup installs the runtime and pinned model and prints confirmation."],
  ]],
  ["Messages and approvals", [
    ["ahub say [@peer ...] <text>", "Send as the caller to @peer or @peer@label, or broadcast without an address. Console messages default to important and peer messages to status. Prefix [STATUS] to batch or [FYI] to record only."],
    ["ahub watch kimi|qwen [--no-thoughts] [--color=auto|always|never]", "person-only transient activity from a headless ACP peer; q quits, approvals stay in console"],
    ["ahub tail", "live stream of messages, states and permission requests"],
    ["ahub permission [<peer> [ask|ask-when-needed|never-ask]] [--yes]", "human only: inspect or set a running peer mode; never-ask requires --yes; config never-ask waits for console y"],
    ["ahub permit <id> <option>", "answer a permission request shown by tail (\"deny\" cancels)"],
    ["ahub answer [<set> <question>=<option>[,<option>]... [--other [<question>=]<text>] [--instructed <quote>]] [--json] [--color=auto|always|never]", "List open hub_ask questions or answer one set. Where allowed, add --other once per question, naming it when answering several. Only the configured conductor may use --instructed on the person's direct instruction in its own session, never for its own set or a relay."],
    ["ahub results [--unread | --read <id> | --read-all | --unread-last] [--json] [--color=auto|always|never]", "Person only. List results from your runs, with unread ones marked *. Listing leaves receipts unchanged. Choose at most one flag to filter or change read status."],
    ["ahub roster [list] [--json] [--color=auto|always|never]", "Show participation, start mode and retained work for every peer. In agent shells use ahub roster without list."],
    ["ahub roles [--json] [--color=auto|always|never]", "Show active roles, planner, role sources and eligibility, observed and next modes, worker attachment, delivery readiness and next frontend or watch pane. Task eligibility stays unevaluated. AREV reviews PRs."],
    ["ahub roster add <peer> [--yes] | remove <peer> [--yes] [--now]", "person or configured conductor: change live participation through settings; add shows a preflight (CLI version, start mode, for jcode its home and MCP servers) and asks y/N, or needs --yes without a terminal; removal previews retained messages and task handoff; remove also deletes the roster key of an instance no longer declared"],
    ["ahub autonomy on [--all-projects] [--yes] | off [--all-projects] | status [--json]", "person only: apply the autonomy preset and machine default with one confirmation, optionally to every registered project; off removes fixed preset keys (manual edits included); status reports modes, floor enforcement and Claude homes; settings undo restores a live-hub project write"],
    ["ahub model set <peer> <model> | clear <peer> | list [--json]", "person only: select a runtime model at the next turn, clear its override, or inspect effective models and pending changes; unsupported peers need a restart"],
    ["ahub settings [list] [--json] | get <key> [--json]", "the settings the dashboard can change, each with its value, the file it comes from and when it applies; get sdlc.mode or sdlc.required_checks reads running and file values without adding writable keys"],
    ["ahub settings set <key> <value|inherit> [--yes] [--preview] [--now] | undo | reload", "--now applies roster changes only. Applying never-ask requires --yes. memory.sync_interval_min applies live (0 disables sync). Agent sessions may preview operational or roster participation keys. Conductor writes are limited to live operational keys and preserve person undo. Other keys, undo and reload require the person. Set instructed.mode in your own terminal. Its local copy reflects hub.db."],
    ["ahub settings edit <config.local.json|sdlc.toml> (set <path> <json> | remove <path>)... [--reason <text>] [--preview] [--yes] | backups [--json]", "human only to write: structural config (instances, review, snapshots, approvals, context.gate, research.runners, sdlc.toml mode and required_checks) validated by the hub's own loaders, previewed as a diff and written with a backup; --preview shows that diff to any agent session and writes nothing; a key that runs code or locates secrets needs its name typed, never --yes"],
    ["ahub pause|resume <peer>", "hold a peer's deliveries in its queue / release them"],
    ["ahub title <peer> <text...>", "person only: replace a Pi or local-worker session title; native-title peers rename in their own UI"],
    ["ahub queue list [--peer <id>] [--all] [--json] [--full] [--color=auto|always|never]", "Agents can inspect public metadata. Held bodies require the person or conductor. Settled rows are hidden by default. Only table output reports the hidden count on stderr. --all shows them."],
    ["ahub queue show <delivery-id> [--json] [--color=auto|always|never]", "person or configured conductor: inspect one delivery and revision; agent output uses the public view"],
    ["ahub queue resolve <delivery-id> --action completed|retry|discard --reason <text> [--revision <n>] [--json] [--color=auto|always|never]", "person or configured conductor: resolve a queued or needs_review delivery; --revision binds the displayed row instead of a fresh show; a queued delivery can be discarded while its peer is busy, and a refusal names its cause"],
    ["ahub queue discard --peer <id> --reason <text> [--state queued|needs_review|failed] [--yes] [--json] | discard --peer <id> [--state queued|needs_review|failed] [--json]", "The person or configured conductor can preview the count without a reason. Only --yes discards and requires --reason. Defaults to queued and unsettled failed deliveries for this peer. --state selects one kind, required for needs_review."],
  ]],
  ["Tasks and review", [
    ["ahub board import github --label <label> [--milestone <milestone>] [--repo <owner/repo>]", "person or configured conductor: read bounded open issues into deduplicated Backlog; never writes GitHub"],
    ["ahub board [state | --ready] [--columns] [--release <name> | --release-id <id>] [--json] [--full] [--color=auto|always|never] | --handoffs [--json] [--full] [--color=auto|always|never]", "--full shows whole titles and SDLC advice. --ready shows unblocked proposed tasks. --handoffs shows outbound work and its last reported state, ignoring task filters and columns."],
    ["ahub task propose [--class <c> | <class>] <title...> [--owner <peer>] [--path <p>]... [--after <id>]... [--urgent] [--needs-network] [--needs-worktree] [--backlog] [--detail <text>]", "A leading class word sets the class only without --class and with more title words. --owner reserves a peer for backlog or blocked work and otherwise assigns it now. The hub can provide a sandboxed owner with a task worktree and commit and push at completion."],
    ["ahub task handoff --list | --sync | --project <root|id> [<class>] <title...> [--path <p>]... [--issue <n>] [--task <n>] [--detail <text>] [--duplicate-ok <reason>] [--key <uuid>] [--json] [--color=auto|always|never]", "person, or the configured conductor on the person's direct instruction naming the target and project (a hub without handoff_step takes only a one-use exact instruction in managed Claude). Propose work on a running registered project. Agents can read --list. Nothing is queued. A feature or behavior change first needs a spec issue there (--issue), and an issue that already has an open task there is refused with those ids unless --duplicate-ok <reason>; a handoff the target did not confirm is reported as outcome_unknown with a key, and --key <uuid> files the same request once; --list shows each handoff with its age and whether its target is reachable (reachable, unreachable with the cause, or moved), and --sync asks every target now instead of at the next 5-minute pass; its state changes show in ahub board --handoffs (an agent that hands off gets them as task messages)"],
    ["ahub backlog list [--json] [--full] [--color=auto|always|never] | add <class> <title...> | plan <id> <revision> <fields-json> <reason...> | pin <id> <revision> true|false <reason...> | person <id> <revision> true|false <reason...> | undo <id> <revision> [--json] [--color=auto|always|never]", "list, add, pin and person are the person's; plan and undo also the configured conductor's, recorded under its name (a conductor's undo leaves a person-written revision to the person): plan work with a reason; {} records a note-only revision, fields.sdlc sets backlog repo/issue identity and clears old spec acceptance; preserve pins/frozen scope and refuse stale edits; person marks a leg only the person can run (live receipts, their accounts or approvals): no agent is offered it, auto pull and the idle sweep skip it, and it counts toward no planner WIP; list is by rank and shows it as waiting on the person (--json: raw listing)"],
    ["ahub structure check [--json]", "check project file budgets and shared names using .agenthub/sdlc.toml"],
    ["ahub structure baseline --write", "create an initial baseline for review, or shrink the existing baseline"],
    [`ahub roadmap ${ROADMAP_FORMS.list} | ${ROADMAP_FORMS.show}`, "read public milestone membership and computed progress; private work is a count, unavailable evidence stays unknown"],
    [`ahub roadmap ${ROADMAP_FORMS.new}`, "planner or conductor: create a milestone without GitHub writes or roadmap model calls"],
    [`ahub roadmap ${ROADMAP_FORMS.edit}`, "Give --revision from roadmap show and at least one field to change. Reload after a stale revision."],
    [`ahub roadmap ${ROADMAP_FORMS.link} | ${ROADMAP_FORMS.unlink} | ${ROADMAP_FORMS.order} | ${ROADMAP_FORMS.state}`, "planner or conductor: link and order; done and dropped require the person"],
    [`ahub roadmap ${ROADMAP_FORMS.unplaced}`, "read open issues, tasks and active or draft specs no milestone places, each with why; private tasks are a count; partial means a lower bound"],
    [`ahub roadmap ${ROADMAP_FORMS.triage} | ${ROADMAP_FORMS.accept} | ${ROADMAP_FORMS.reject}`, "planner or conductor: the hub model suggests a milestone for unplaced work, citing ids and words; nothing is linked until accept"],
    [`ahub roadmap ${ROADMAP_FORMS.decompose}`, "A planner or conductor can request parts based on the milestone outcome, linked specs and issues. Each pending part cites a source and proposes a spec issue or task. Choose either --accept <part> to hold a linked intake draft until the person runs ahub intake approve, or --publish to preview issues for held public spec parts. Add --apply --confirm <fingerprint> to create and link them under roadmap.github_write."],
    [`ahub roadmap ${ROADMAP_FORMS.importGithub}`, "person to --apply, or the configured conductor on the person's exact instruction, whose child runs their own command and records that peer on what it creates and links; create proposed milestones from open GitHub milestones and link their issues; without --apply it is a dry run any agent session may run, idempotent, and never writes GitHub"],
    [`ahub roadmap ${ROADMAP_FORMS.check} | ${ROADMAP_FORMS.sync} | ${ROADMAP_FORMS.export}`, "check drift, preview an opt-in GitHub mirror or export a screened roadmap; GitHub apply requires a confirmed preview"],
    ["ahub release new <name> <goal> <order> | list | show <name> | plan <name> <revision> <dates-json> | activate|freeze|ship|drop <name> <revision> [--json] [--color=auto|always|never]", "Agents use release show <name> without display flags. The conductor can list public rows. In a terminal, plan takes a JSON object with plannedStart, cut or ship in UTC milliseconds or null. In a managed instruction use start=YYYY-MM-DD cut=YYYY-MM-DD ship=none. Ship only records board state."],
    ["ahub backlog split <id> <revision> <parts-json> <reason...> [--json] [--color=auto|always|never]", "person or configured conductor: stage2..8 child prerequisites; original task retains integration, undo refuses used or changed children"],
    ["ahub backlog pull-ready <id> <revision> <reason...> [--json] [--color=auto|always|never]", "person or configured conductor: reserve an eligible WIP slot before routing; pending unowned work can be undone"],
    ["ahub backlog pull|return <id>", "person or configured conductor: pull backlog into To Do or return ownerless proposed work; --backlog on task propose stages unoffered work"],
    ["ahub smoke run --help | (live) ahub --live-test smoke run qwen-dual-output --project-id <id> --receipt <file.json> [--timeout-ms <100..120000>] [--json]", "Use a disposable ahub-smoke-* Git root directly under the temporary directory with no refs, tracked files or remotes. Keep AGENTHUB_HOME and the state directory inside that root. Set PROJECT_ID to its registered id. Run ahub --live-test smoke run qwen-dual-output --project-id \"$PROJECT_ID\" --receipt receipt.json with OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL set. This checks a submit, a queued second submit and process cleanup in an isolated native HOME. Real-account verification is separate."],
    ["ahub releases list [--json] [--ascii] [--color=auto|always|never]", "Person only. List release entries with kind, version, digest, size and references."],
    ["ahub releases prune [--kind <capture|coordinator-source|registry-install>] [--older-than <days>] [--apply] [--json] [--ascii] [--color=auto|always|never]", "Any agent may preview pruning. Agent previews skip process checks (processTableSkipped) and can include live entries. Only the person applies. Apply rechecks references including live processes and preserves unreadable references, unknown layouts and symlinks."],
    ["ahub broker serve [--hostname <host>] [--port <0..65535>] [--public-url <ws[s]://host/>] [--owner <fingerprint>]... [--state-dir <dir>]", "person only: standalone ciphertext relay; default loopback port 8788, public WSS needs owner allowlist and TLS termination"],
    ["ahub broker room drop <room> --yes [--state-dir <dir>]", "person only, broker stopped: forget one room's pins, floors and queued ciphertext; other rooms stay intact"],
    ["ahub room create <name> --broker <url> [--label <id>] | invite <name> [--accept <request>] | join <token> [--name <name>] [--label <id>] | join <name> --roster <signed-roster> | leave <name> | revoke <name> <fingerprint> | expose <name> [<peer>...] [--confirm <member-fingerprint-prefix>]", "person only, never --live-test: every mutation displays both fingerprints, then requires TTY y/N (default No) or --confirm matching 16..64 lowercase hex of the member fingerprint; exchange artifacts out of band, never invitation secrets through the broker"],
    ["ahub room resolve <name> --frame <digest> --action accept|discard [--confirm <member-fingerprint-prefix>]", "person only, never --live-test: dispose one uncertain incoming application after fingerprint confirmation; no republish or signed receipt"],
    ["ahub room list [--json] | status [<name>] [--json]", "read-only room ids, owner/member fingerprints, epochs and link states; agent shells may read; no message bodies or invitation secrets"],
    ["ahub room inbox [<name>] [--json] | inbox show <id> | inbox done|discard <id>", "person only, never --live-test: metadata list, one untrusted console body, or local body purge; completed (inbox) means admitted, never read"],
    ["ahub source add <path|url> | list [--json] [--color=auto|always|never]", "List is person only. The person or conductor can add a source. In sources/<id>/ replace the colon of src:<16 hex of the SHA-256> with a hyphen. Each directory holds meta.json, raw and optional text. URLs use https only, at most 5 redirects. Inputs over 16 MiB fail. A source stays private if either path (typed or resolved) matches pii.paths or text matches signals.pii_patterns. Private status is never downgraded."],
    ["ahub schedule list | run <id> | pause <id> | resume <id> [--json] [--color=auto|always|never]", "list is person only; run, pause and resume are the person's or the configured conductor's: the machine-local schedules (`schedules` in .agenthub/config.local.json); list shows each one's next run, run proposes one now through the same hold, open-task and PII path as the timer and restarts its period, pause stops the timer proposing it without counting a skip, resume starts a fresh period so a pause is never replayed as a run"],
    ["ahub intake \"<text>\" [--source <id>...] | approve <id> | discard <id> [--json] [--color=auto|always|never]", "Create a draft backlog card (person only). Repeat --source once per registered src: id. A planner can split it with hub_backlog_split or the model proposes parts. PII requests go only to an on-prem model, never to a planner. The person or conductor approves the draft and parts before offers. Discard cancels them through task cancel (person only)."],
    ["ahub capabilities [--json] [--color=auto|always|never]", "person only, never a conductor or an agent shell: list each attached peer's skills and commands (Kimi 2.3.2, 2.9.0 and 2.10.0, Qwen 0.26.1 sessions, Codex 0.166.0, 0.174.0 and 0.177.3 skills; other versions need exact trust), whether you share each one, its digest and the class a call would count as; sharing is invocation.share in .agenthub/config.local.json, this machine only; it only lists and never calls anything"],
    ["ahub learn list [--all | --accepted] | accept <id> | reject <id> [--json] [--color=auto|always|never]", "Person only. Review a recurring issue or followed checklist line. Accept adds or removes the line in config.local.json and closes the card. Restart to apply. Use ahub settings undo to revert. Reject only closes the card. --all includes decided candidates. --accepted shows followed lines, status and checklist size."],
    ["ahub study draft <parent> <contract.json> | revise <id> <revision> <contract.json> | approve <id> <revision> | close <id> <revision> --reason <text> | approve-protocol <hash> [--json] [--color=auto|always|never]", "person only: store a research campaign contract as a draft, revise it, approve it (the only step that creates the unit tasks and lets work start) or close it; approve-protocol binds approval to the exact protocol and evaluator hashes; a planner drafts through hub_study_draft and hub_study_revise and can never approve"],
    ["ahub study evidence <ev-id> [--revision <n>] | evidence --task <task> | check <task> <manifest.json> [--json] [--color=auto|always|never]", "explicit evidence provenance and offline synthesis readiness: single-link reads reuse research scope/privacy; task inventory and check are person-only. Complete claim/link inventories and registered deliverable hashes bind the manifest. Separate citation, locator, person judgment, contradiction and artifact statuses never certify truth; a non-ready check exits nonzero"],
    ["ahub study show [<id> | --after <id>] [--json] [--color=auto|always|never]", "read-only for anyone: list this project's research campaigns, 50 per page (the page names the --after cursor that continues it), or one campaign's coverage per unit, handoff state, budget support and why dispatch is held; a private campaign, task or source shows ids, counts and states only"],
    ["ahub study experiments (--campaign <id> [--after <n>] | --attempt <ra-id> [--events-after <n>] | --plan <hash> --baseline <ra-id> --variant <ra-id>) [--json] [--color=auto|always|never]", "read-only for anyone, the same read as hub_experiment_show: a campaign's recorded attempts (50 a page, --after continues), one attempt with its events, or one comparison under a recorded plan; each value names its provenance and a declared value is never shown as observed"],
    ["ahub deliverables [--task <id>] [--approved] [--check] [--json] [--color=auto|always|never]", "what each task delivered and a reviewer approved, by id, hash and size (a path only where the PII screen allows); --check measures the files now and marks one changed since review; an agent sees only the tasks hub_task_show shows it"],
    ["ahub task review-decide <id>", "Attested Claude conductor only. Redirect the person's decision as one JSON object up to 16 KiB with choice, reason, quote and finding for accepted. Omit id."],
    ["ahub task show <id> [--json] [--full] [--color=auto|always|never] | escalate <id>", "Show task history (public view for agents). Missing tasks exit 1 even with --json. The person or configured conductor can escalate to the next peer in escalate_to."],
    ["ahub task receipt-propose | receipt-show (request on stdin)", "Person only. The hub must advertise private_receipts. In the state directory, use a regular receipt-scope.key file you own (0600, one link, 64 lowercase hex digits, no newline). Redirect one UTF-8 JSON object up to 64 KiB and type yes on the controlling terminal. Keep inputs off argv. receipt-show takes only commitment (64 lowercase hex digits, separate from the key). It returns receipt, spent or not_found. Storage failures are errors. receipt-propose also takes class, title and detail, and requires the unchanged dev profile and active PII screen. Title whitespace collapses before truncation to 300 UTF-16 units. Detail allows 8000 units. If screening does not clear a created task, the commitment is spent and the result is created_without_receipt. After an unknown outcome use receipt-show before resubmitting."],
    ["ahub task role <id> <role|none>", "the person, or an agent on a task it owns: change bounded catalog guidance on an open task; routing and authority are unchanged"],
    ["ahub task assign <id> <peer> [--role owner|reviewer|planner] [--revision <n>]", "A direct conductor can assign owner (default) or reviewer without --revision. For a person-only planner choice the configured conductor's session needs an exact command. Other managed sessions allow confirmed intent. Waiting tasks reserve owners. Assign arev --role reviewer to request one more AREV run on a stopped head. --revision guards console actions."],
    ["ahub task unassign <id> [--role owner|reviewer] [--revision <n>]", "person or configured conductor: remove the owner/reservation or reviewer without routing a replacement or stopping native work; preserves the actual actor"],
    ["ahub task claim <id> <slot> <supported|unsupported|unclear> [--model <label>] [--model-said <supported|unsupported|unclear>] [--manifest <manifest.json> --disposition <resolved|qualified>]", "The person decides each claim by 1-based slot. A managed conductor may record the exact instructed slot and verdict on another owner's task. Only the person's terminal accepts model metadata or the paired synthesis manifest and disposition. A later verdict replaces the earlier one."],
    ["ahub task cancel <id> --reason <text> [--superseded-by <ref>] [--revision <n>] [--json] [--color=auto|always|never]", "the person, an agent on its own task as hub_task_cancel allows (effective planner, own backlog or proposed card without work evidence), or the configured local conductor on eligible public work. The conductor checks the card and supplies --revision for started work or work with evidence. Direct conductor cancellation preserves PRs, worktrees and native turns. The person can also type `/agent-hub:ahub run task cancel <id> --reason <word>` in the managed conductor session (one-word reason, no --json or --color)"],
    ["ahub task label <id> ok|regressed|reverted|incomplete|wrong|abandoned [--created <time>]", "your later verdict on an approved task, kept in the research records (research must be on); an agent labels only a task it owns, and the configured conductor another owner's current approved task only on the person's exact instruction in its managed session; the record names the agent; --created is the person's"],
    ["ahub review <id> approved|changes_requested [note...] [--unmet <item>]... [--head <sha>] [--findings <json>] [--security-pass <json>]", "Give a verdict. --findings takes a JSON array. --security-pass requires advise or enforce. A confirmed intent verdict covers only another peer's public task assigned to the person for review at its filed head. In ahub console select the task, press r, then a to approve or c to request changes."],
    ["ahub arev <id> host|packet|show|gate [--json] [--ascii] [--color=auto|always|never]", "For a public filed task, use the console or conductor. Read rotation preview, packet counts, record and gate. All forms accept the display flags. Show can return a null record and omit revision. Check held separately. Gate exits 1 if absent or open. No posting."],
    ["ahub arev <id> run --head <sha> --base <sha> [--json]", "Run or record only on an unheld task in review. Pass the pins from show in the displayed flag order. Run requests the counted reviewer once."],
    ["ahub arev <id> record --head <sha> --base <sha> --record <digest> [--json]", "apply the existing AREV result through normal board checks"],
    ["ahub arev <id> resolve|decide [--json]", "Consume a matching exact instruction in the managed Claude conductor session. The person types /agent-hub:ahub run arev <id> resolve <finding> --pr <n|none> --head <sha> --base <sha> --record <digest> --revision <digest> --as accepted --rationale <words>. Use one finding token up to 512 characters, a 64-digit lowercase hex revision and up to 500 characters of rationale. For a stopped PR use decide without a finding, a numeric PR, --record none if unreviewed, and --as redesign|narrow|split|continue. Check show before retrying an uncertain response. No approval, ready, merge or post."],
    ["ahub review brief <id>", "print the review brief of a task's commit: reviewable and excluded files, rules, coverage to account for"],
    ["ahub route explain <id>", "why a task went where it went, its reserved owner and the planner walk included"],
    ["ahub route explain --class <c> <title...>", "what would happen to such a task now"],
    ["ahub ask [--remember] <question...>", "In your own terminal, get an answer citing board, memory, eligible public corpus notes and run log IDs. --remember saves an eligible model answer as a candidate for person review."],
    ["ahub remember <text...>", "save a note to the memory all agents share"],
  ]],
  ["Budget", [
    ["ahub budget [--json] [--full] [--color=auto|always|never]", "quota windows per peer with each number's kind (native, count, manual) and source, what is left and when the window would reach its limit at the recent hourly burn rate (or why there is no forecast), why a peer shows no number, who is paused until when, and the reviewer quota admission rule"],
    ["ahub budget renew <peer> --reset [--json] [--color=auto|always|never]", "person only: clear the account's earlier quota readings after refreshing the same account and retain the budget gate"],
    ["ahub budget renew <peer> --switched [--json] [--color=auto|always|never]", "person only: clear earlier quota readings after switching accounts, with a Codex home comparison and restart steps where required"],
    ["ahub budget set <peer> <0..1> [--resets-in <duration>] [--window 5h|week]", "Console only. Enter a quota reading and optional reset interval such as 90s, 30m or 5h."],
    ["ahub budget resume <peer>", "Console only. Override a budget pause and ignore readings for that peer until reset."],
    ["ahub budget execution status [id] [--json] [--color=auto|always|never]", "Console only. Read execution counters and limits."],
    ["ahub budget execution configure <config.json> [--reason <text>] | disable <id> [--json] [--color=auto|always|never]", "Console only. Set or disable Pi and local limits on calls, time and tokens. Configuration reasons may contain up to 280 characters."],
  ]],
  ["History and reports", [
    [`ahub guidance probe ${Object.values(GUIDANCE_PROBE_USAGE).join(" | ")}`, "Person or configured conductor only. Pass a JSON file path to --file. The receipts form reads sealed receipts, the outcome denominator and comparability reasons. Only the conductor starts live execution for the id set in AGENTHUB_LIVE_GUIDANCE_PROBE_ID at hub startup."],
    ["ahub guidance create --file <file.json> [--json]", "record a bounded immutable advisory proposal through current task authority; no activation or probe"],
    ["ahub guidance list --task <n> --task-created <ms> [--cursor <token>] [--json]", "bounded guidance metadata pages; withdrawn history and withheld fields remain explicit"],
    ["ahub guidance show --task <n> --task-created <ms> --id <hash> [--json]", "screened editable-section diff selected by existing variant id, never a displayed experiment label"],
    ["ahub guidance withdraw --task <n> --task-created <ms> --revision <r> --id <hash> [--json]", "one-way withdrawal using current task flow; retained history never becomes active guidance"],
    ["ahub lineage show (--task <n> | --attempt <ra-id> | --root <json> [--task-scope <n> --task-created <ms>]) [--cursor <token>] [--nodes <n>] [--edges <n>] [--bytes <n>] [--json]", "bounded execution metadata and explicit evidence strengths; unavailable stays unknown, with no probes or replay"],
    ["ahub lineage link --task <n> --task-created <ms> --revision <n> --ref <json> [--from <json>] [--json]", "register a declared metadata link through the task's current authority and revision; no producer attestation"],
    ["ahub turns [peer] [--limit <n>] [--json] [--color=auto|always|never]", "Show recent turns and observed file changes with Git or opt-in shadow snapshots."],
    ["ahub undo <turn> [--yes] [--context]", "Copy the full id from ahub turns. Preview the restore plan and available projected diff. Later or overlapping changes can block restoration. For the latest turn of an attached Codex peer, --yes --context reverts the conversation before the final file check."],
    ["ahub report [--since 7d|<iso>] [--by task] [--json] [--ascii] [--color=auto|always|never]", "turns, tokens, messages, overlaps and task events per period"],
    ["ahub report --person-steps [--since 7d|<iso>] [--by task] [--json] [--ascii] [--color=auto|always|never]", "person and instructed steps, repeated decisions, waits and missing evidence"],
    ["ahub report --dogfood [--since 7d|<iso>] [--json]", "Read a seven-day scorecard by default. Covers flow, quality, cost, delivery, performance and adoption. Missing evidence stays unknown."],
    ["ahub usage [--since 7d|<iso>] [--by peer|task|issue|pr|release|day|model] [--json] [--color=auto|always|never]", "Group token counts by peer or another --by field. Each number names its source. --since includes the full UTC day containing the timestamp and all later days. Watch stderr for a partial totals warning while the roll-up catches up."],
    ["ahub usage limits [--peer <id>] [--limit <n>] [--json] [--color=auto|always|never]", "Show quota windows, pauses, resumes and resets. --limit accepts 1 to 5000 rows (default 200)."],
    ["ahub usage total [--json] [--color=auto|always|never]", "lifetime development tokens since the first event, per peer and overall"],
    ["ahub export [--since 7d|<iso>]", "Export events.jsonl without message bodies. The conductor receives up to 1000 screened events from the last 128 KiB of the live log."],
    ["ahub export --format jsonl --read-only [--cursor <cursor>] [--limit <rows>]", "resume a content-free current-project export without a daemon; refuses --project, --since, --live-test and tools-role delegation"],
    ["ahub research [--since 30d] [--all] [--json]", "success, first-pass, rework and check-failure rates, tokens and wall time per approved task (cancelled tasks have records too and are not counted), from the opt-in research records"],
    ["ahub research addons [--since 30d] [--all] [--json]", "approved tasks with each add-on (claude-mem, ponytail, ripwire, ...) on against off, with intervals; association, not cause"],
    ["ahub research export [--format jsonl|csv | --dataset <dir>] [--since 30d] [--all]", "Export research IDs and counts without text. --dataset writes per-project tasks.jsonl, manifest.json and quality.json. Choose a dedicated directory under your home with no overlap with current or registered project roots or state directories."],
    ["ahub research backfill", "The person or conductor can append missing research records and fill later merge or owner-model evidence from retained events."],
    ["ahub bench run <suite.json> --arm <label> [--repeat <n>] [--tasks a,b] [--addon <name>=on|off]... [--memory off|claude-mem|native|both]", "run a benchmark suite against the peers attached here, in a project kept for benchmarks (it resets the work tree; person or configured conductor); --addon and --memory declare the arm's add-on and memory state and refuse a setup that differs"],
    ["ahub bench list|status [--json]", "List local runs or use status for runs marked running or unknown."],
    ["ahub bench report <run> [--json]", "pass rate, first pass, rework, tokens and wall time per task and overall"],
    ["ahub bench compare <run|arm> <run|arm>... [--suite <name>] [--mixed] [--json]", "compare arms of one suite with 95% bootstrap intervals; inconclusive below 5 counted attempts per arm"],
    ["ahub bench export [--format jsonl|csv]", "benchmark records for outside analysis: ids, outcomes and counts, never suite text"],
    ["ahub check-path <file> [--peer <id>]", "other owners' open tasks that claim or changed a file"],
    ["ahub memory [list] [--tier short|long] [--kind <kind>] [--peer <p>] [--machine <id>] [--since <iso>] [--limit <n>] [--json]", "List project memory. Search accepts the same filters. A person may use --history or --as-of <utc> on list, search, show or graph."],
    ["ahub memory search <words> [--ungrouped] | show <id> | graph <id|node> [--hops 1|2] [--history | --as-of <iso>] [--json]", "Search groups visible hits by task unless you use --ungrouped or a historical view. Show includes provenance. Graph requires console authority."],
    ["ahub memory promote|demote|forget <id> | supersede <old> <new> | rebuild", "change memory: move an entry between tiers, forget it, mark it superseded, or rebuild the index from the logs; an agent shell's change is recorded as that agent"],
    ["ahub memory sync [--remote <private git url>] [--json] | machine [--label <name>]", "sync hub memory with your other machines through a private git remote, or show or name this machine"],
    ["ahub memory import claude-mem [--db <path>] [--limit <n>] [--restart] [--json] | dedupe [--apply] [--json] | suggestions [--json] | confirm|reject <id>", "Import hub notes from claude-mem. Dedupe previews unless --apply records the changes. The person confirms or rejects model-suggested links."],
    ["ahub memory decay [--days <n>] [--json]", "list long-term entries older than N days (default 90) that no open goal links; review only, nothing is changed"],
    ["ahub memory declined [--json]", "list declined physical outbound row ids and safe rule labels; never shows row text; reports incomplete scans explicitly"],
    ["ahub memory profile-check [--json]", "check memory bindings (agent: own project only, person: registry inventory for migration). Exit 1 if not ready"],
    ["ahub memory review on|off|status [--json]", "the person's switch for the scheduled memory review: on needs both token caps in memory.review, off stops the schedule at once and cancels the review card a run left open; status shows the period, the caps and the next run"],
    ["ahub goal [list] [--all] | show <id> [--json]", "long-term tasks: state, which machine holds each and until when, linked board tasks"],
    ["ahub goal new <title> [--milestone <text>]... [--depends <id>]... [--shared] | link <id> <task> | state <id> open|active|blocked|done|dropped | done <id> | take <id> [--force]", "In the conductor session type /agent-hub:ahub run goal new Ship docs or an exact link, state, done or take. Sharing and forced takeover require a terminal"],
  ]],
  ["Hooks", [
    ["ahub check-path --hook [--peer <id>]", "check-path as a Claude Code PreToolUse hook (templates/claude-hooks.json); never blocks"],
    ["ahub check-path --compile [--color=auto|always|never]", "compile the hook ahead of time for this install (Bun 1.5.0 or later); the hook then starts faster"],
    ["ahub facts --hook", "turn-free facts as a Claude Code PreToolUse, PostToolUse and Stop hook (issue #108); never blocks"],
  ]],
  ["Dashboard", [
    ["ahub ui [--no-open [--json]]", "open the local dashboard with configured attention character (or print its one-time link; --no-open --json prints readiness)"],
    ["ahub ui --settings [--no-open [--json]]", "human only: open it with a settings session, which for 15 minutes may change permission modes, routing, start settings and structural config"],
    ["ahub ui --all [--no-open [--json]]", "open the unified project dashboard; --no-open --json prints readiness"],
    ["ahub ui --all --stop [--json]", "stop only the dashboard manager; --json prints a stop receipt"],
    ["ahub manager", "internal: the dashboard manager process that ahub ui --all starts"],
  ]],
];
type HelpDefinition = Pick<AdapterDefinition, "kind" | "projection" | "instances"> & {
  cli: Pick<AdapterDefinition["cli"], "usage">;
};

// used-by: test/guidance-probe-usage.test.ts
export function helpEntries(definitions: readonly HelpDefinition[] = Object.values(NATIVE_CLI_HELP)): readonly HelpEntry[] {
  const byKind = new Map(definitions.map(definition => [definition.kind, definition]));
  const order = [...definitions].sort((left, right) => compareNativeRank(left.projection?.helpRank, right.projection?.helpRank))
    .map(definition => definition.kind);
  const native = order.flatMap(kind => byKind.get(kind)?.cli.usage ?? []);
  const instanceKinds = order.filter(kind => byKind.get(kind)?.instances !== undefined);
  const instances: readonly [string, string] = [`ahub ${instanceKinds.join("|")} --as <instance> [options...]`, "Give --as once before the -- separator for a matching instance declared under instances in .agenthub/config.local.json. Hub-run reviewers and headless implementers take no launch overrides. Extra Jcode, Kimi and Qwen instances run headless. Pi receipt abandonment excludes --as."];
  return SECTIONS.flatMap(([section, rows]) => {
    const entries: readonly (readonly [string, string, string?])[] = section === "Agents" ? [rows[0]!, ...native, ...(instanceKinds.length ? [instances] : []), ...rows.slice(1)] : rows;
    return entries.map(([usage, description, summary]) => ({ section, usage, description, ...(summary ? { summary } : {}) }));
  });
}
export const HELP = helpEntries();

const COMMAND = /^ahub (-{0,2}[a-z][a-z-]*(?: ?\| ?-{0,2}[a-z][a-z-]*)*)/;
/** The command words a usage documents: `ahub pause|resume <peer>` documents pause and resume. */
export function helpCommands(entry: HelpEntry): string[] {
  return COMMAND.exec(entry.usage)?.[1]!.split(/ ?\| ?/) ?? [];
}


/**
 * CLI output standard v1, Help: the overview lists each command once as `  <name>  <one-line summary>` in two aligned columns; the long text, every usage form
 * and every flag are in `ahub help <command>`. A summary is at most SUMMARY_MAX cells. A command not named here (the native agents, whose text comes from their
 * adapter definitions, never from a table that names a peer) takes the first clause of its description. `<group>/<command>` wins over `<command>` where one name
 * means two things (`backlog`, `check-path`).
 */
const SUMMARY_MAX = 56;
const SUMMARIES: Readonly<Record<string, string>> = {
  specs: "read design specs and check their freshness", worktrees: "list worktrees, preview and confirm cleanup", "--project": "run a command against another project",
  projects: "list registered projects and live status", setup: "install the plugin and hooks, choose default agents", init: "write .agenthub/config.json and the AGENTS.md block",
  "--live-test": "user-authorized, audited console delegation", help: "this overview, or one command's usage", version: "print the installed version", completion: "print a shell completion script",
  up: "start the daemon and this project's default agents", console: "open the human console", pet: "read attention without connecting", sdlc: "read lifecycle gates and the next action",
  "Daemon and runtime/backlog": "return accepted untouched work to the backlog", status: "is the hub OK, and what to do next", logs: "show the hub log", doctor: "check tools, daemon, plugin, models and memory",
  agents: "show each agent CLI's version and verdict", accounts: "print an accounts block from Orca (person only)", kill: "stop this project's hub", down: "stop this project's hub (same as kill)", reset: "discard queued deliveries and clear holds",
  restart: "recover this project's runtime", upgrade: "review and upgrade this project", recovery: "inspect, resume or abort a held operation",
  daemon: "internal: the detached hub process", host: "internal: the shared per-runtime host process", "recovery-run": "internal: a detached recovery runner",
  role: "read catalog guidance for a role", stop: "stop a hub-owned headless peer", peer: "hand the attached session to a standby", models: "inspect local model state",
  say: "send a message as the caller", watch: "watch a headless ACP peer's activity", tail: "live stream of messages and states", permission: "inspect or set a peer's permission mode",
  permit: "answer a permission request", answer: "list and answer open hub_ask questions", results: "list what your runs left behind", roster: "every known peer and its participation",
  roles: "each peer's flow roles, planner and reviewers", autonomy: "apply the autonomy preset", model: "select or inspect runtime models", settings: "list, read and change settings",
  pause: "hold or release a peer's deliveries", title: "rename a Pi or local-worker session", queue: "inspect and resolve durable deliveries",
  board: "show the task board, import open issues", task: "put tasks on the board and move them along", "Tasks and review/backlog": "plan, pull and return backlog cards", roadmap: "milestones and their computed progress",
  release: "plan and ship releases", releases: "list and prune hub runtime copies", smoke: "live smoke test in a temporary project", broker: "run the ciphertext relay for rooms", room: "encrypted rooms, peers can list and read status",
  source: "register inputs as content-hashed sources", schedule: "list and run machine-local schedules", intake: "turn a plain request into a draft backlog card",
  capabilities: "list the skills each attached peer offers", learn: "review recurring-criterion candidates", study: "research campaign contracts",
  deliverables: "what each task delivered and a reviewer approved", arev: "inspect or run a task-bound AREV review", review: "give a review verdict on a task", route: "why a task went where it did",
  ask: "answer from board, memory, corpus and log evidence", remember: "save a note to shared memory", structure: "check file budgets and shared names", budget: "quota windows per peer and why one is paused",
  instructed: "run a confirmed exact or intent instruction",
  guidance: "guidance declarations and the probe lifecycle", lineage: "execution metadata and evidence strengths", turns: "recent turns and the files each changed",
  undo: "put back the files a turn changed", report: "turns, tokens, messages and task events", usage: "tokens per group from the roll-up", export: "events as JSON lines",
  research: "success and rework rates per approved task", bench: "run a benchmark suite against attached peers", "History and reports/check-path": "other owners' open tasks that claim a file",
  memory: "the hub's own project memory", goal: "long-term tasks and who holds them", "Hooks/check-path": "Claude PreToolUse hook for file claims", facts: "Claude hook for turn-free facts",
  ui: "open the local dashboard", manager: "internal: the dashboard manager process",
};
/** The first clause of a description, cut at a word and ended with `...` when it is longer than the column: the whole text is `ahub help <command>`. */
function firstClause(description: string, max: number): string {
  const clause = description.replace(/\s*\([^)]*\)/g, "").split(/;(?= )|\. /)[0]!.trim();
  if (Bun.stringWidth(clause) <= max) return clause;
  // A clause that is too long ends where its sentence first pauses (`:` or `, `) when that leaves a readable summary; otherwise it is cut at a word and ended with `...`.
  const pause = clause.search(/: |, /);
  if (pause >= 8 && Bun.stringWidth(clause.slice(0, pause)) <= max) return clause.slice(0, pause);
  let out = "";
  for (const word of clause.split(" ")) { if (Bun.stringWidth(`${out} ${word}`.trim()) > max - 3) break; out = `${out} ${word}`.trim(); }
  return `${out.replace(/[,:;\s]+$/, "")}...`;
}
/** One overview row: the command words an entry documents (`pause|resume`), and its one-line summary. */
interface OverviewRow { section: string; name: string; summary: string }
export function helpOverviewRows(entries: readonly HelpEntry[] = HELP): OverviewRow[] {
  const shown = new Set<string>(), rows: OverviewRow[] = [];
  for (const entry of entries) {
    const fresh = helpCommands(entry).filter(word => !shown.has(word));
    if (!fresh.length) continue;
    fresh.forEach(word => shown.add(word));
    const own = (word: string) => SUMMARIES[`${entry.section}/${word}`] ?? SUMMARIES[word];
    const summary = own(fresh[0]!) ?? entry.summary ?? firstClause(entry.description, SUMMARY_MAX);
    rows.push({ section: entry.section, name: fresh.join("|").replace(/^version\|--version$/, "version|--version"), summary: Bun.stringWidth(summary) > SUMMARY_MAX ? firstClause(summary, SUMMARY_MAX) : summary });
  }
  return rows;
}

/**
 * #1504 T2, one example or more per command that takes arguments: complete, copyable, and only ever a form, subcommand and flag the command's own usage lists
 * (`test/help.test.ts` runs each against the dispatch table and the usage). A native agent's example is derived from its definition's usage, never named here.
 * Internal commands (`daemon`, `recovery-run`, `manager`, `facts`) have none: nobody types them.
 */
// used-by: test/help.test.ts
export const EXAMPLES: Readonly<Record<string, readonly string[]>> = {
  specs: ["ahub specs check --require-fresh", "ahub specs covers src/cli/help.ts"], worktrees: ["ahub worktrees tidy"], "--project": ["ahub --project ../other-repo status"],
  projects: ["ahub projects --json"], "--live-test": ["ahub --live-test status"], setup: ["ahub setup --agents claude,codex"], init: ["ahub init --profile dev --sdlc advise --dry-run --json"],
  instructed: ["ahub instructed run", "ahub instructed run task assign 12 claude"],
  help: ["ahub help task"], version: ["ahub version"], "--version": ["ahub --version"], completion: ["ahub completion zsh"],
  up: ["ahub up --no-console"], console: ["ahub console --panels"], pet: ["ahub pet --short"],
  structure: ["ahub structure check", "ahub structure baseline --write"],
  sdlc: ["ahub sdlc status 12", "ahub sdlc explain 12 --json"], backlog: ["ahub backlog list --full", "ahub backlog return 12 3 waiting on a spec"],
  status: ["ahub status --verbose"], "launch-line": ["ahub launch-line claude --json"], logs: ["ahub logs -f"], doctor: ["ahub doctor --json"], agents: ["ahub agents --json"],
  kill: ["ahub kill"], down: ["ahub down"], tail: ["ahub tail"],
  reset: ["ahub reset"], restart: ["ahub restart --dry-run"], upgrade: ["ahub upgrade --dry-run"], recovery: ["ahub recovery status"],
  role: ["ahub role list"], stop: ["ahub stop pi"], peer: ["ahub peer takeover codex"], models: ["ahub models status"],
  say: ["ahub say @codex please rebase on main"], watch: ["ahub watch kimi"], permission: ["ahub permission codex ask-when-needed"],
  permit: ["ahub permit 7 deny"], answer: ["ahub answer"], results: ["ahub results --unread"], roster: ["ahub roster --json"], roles: ["ahub roles --json"],
  autonomy: ["ahub autonomy status"], model: ["ahub model list"], settings: ["ahub settings list"], pause: ["ahub pause codex"], resume: ["ahub resume codex"],
  title: ["ahub title pi release review"], queue: ["ahub queue list --peer codex"], board: ["ahub board --ready"],
  task: ["ahub task show 12", "ahub task propose implement Fix the flaky test --path test/a.test.ts"], roadmap: ["ahub roadmap show 3"], release: ["ahub release list"],
  smoke: ["ahub smoke run --help"], broker: ["ahub broker serve --port 8787"], releases: ["ahub releases list"], room: ["ahub room list"],
  source: ["ahub source list"], schedule: ["ahub schedule list"], intake: ["ahub intake \"Add a dark mode toggle\""], capabilities: ["ahub capabilities --json"], learn: ["ahub learn list"],
  study: ["ahub study show --json"], deliverables: ["ahub deliverables --task 12 --check"], arev: ["ahub arev 12 show --json", "ahub arev 12 gate"], review: ["ahub review 12 approved looks good", "ahub review brief 12"],
  route: ["ahub route explain 12"], ask: ["ahub ask what blocks task 12"], remember: ["ahub remember Pi 1.5.2 is verified"], budget: ["ahub budget --full"],
  guidance: ["ahub guidance list --task 12 --task-created 1760000000000"], lineage: ["ahub lineage show --task 12"], turns: ["ahub turns codex --limit 5"],
  undo: ["ahub undo 'codex#mk1x8abc.42'"], report: ["ahub report --since 7d"], usage: ["ahub usage --by peer --since 7d"], export: ["ahub export --since 7d", "ahub export --format jsonl --read-only"], research: ["ahub research --since 30d"],
  bench: ["ahub bench list"], "check-path": ["ahub check-path src/cli/help.ts"], memory: ["ahub memory search sweep"], goal: ["ahub goal list"], ui: ["ahub ui --no-open"],
};
/** Commands nobody types: a process the hub starts, or a hook a tool calls. They have no example. */
export const INTERNAL_COMMANDS: readonly string[] = ["daemon", "host", "recovery-run", "manager", "facts"];

/** One example per native agent, from its own definition: `ahub <kind> --print-command` when its usage has that flag (it prints the launch and starts nothing), else the bare command. */
function nativeExample(command: string, entries: readonly HelpEntry[]): string[] {
  const own = entries.find(entry => entry.section === "Agents" && helpCommands(entry).includes(command) && entry.summary !== undefined);
  return own ? [own.usage.includes("--print-command") ? `ahub ${command} --print-command` : `ahub ${command}`] : [];
}

/** A flag of a command's usages: its value shape as the usage writes it, and the subcommand forms it appears in (empty for the command's base form). */
interface HelpFlag { flag: string; shape: string; /** `=` or a space: how the usage joins the flag and its value, kept so the Flags line reads as the usage does. */ joiner: "=" | " "; forms: string[] }
const FLAG = /(?<![\w-])(-{1,2}[A-Za-z][A-Za-z0-9-]*)(?:=([^\s\]()]+)| (<[^>]+>|[A-Z][A-Za-z]*\b|N\b|[a-z0-9_,.-]+(?:\|[a-z0-9_,.<>-]+)+))?/g;
/** Every flag the usages of `command` name, in the order they first appear, once each. */
export function helpFlags(command: string, entries: readonly HelpEntry[] = HELP): HelpFlag[] {
  const found = new Map<string, HelpFlag>();
  for (const entry of entries.filter(entry => helpCommands(entry).includes(command))) {
    const prefix = COMMAND.exec(entry.usage)?.[0] ?? "";
    let lead = "";
    topLevelPieces(entry.usage).forEach((piece, index) => {
      const body = index === 0 ? piece.slice(prefix.length).trim() : piece;
      const token = body.split(/\s/)[0]!.replace(/[\[\]]/g, "");
      const named = token.split("|").filter(word => /^[a-z][a-z0-9-]*$/.test(word)).join("|");
      // #1504: a piece after ` | ` that starts with a flag or an argument (`task handoff --list | --sync | --project <root|id> ...`) is another way into the form the first piece named
      if (index === 0) lead = named;
      const form = named || lead;
      for (const match of body.matchAll(FLAG)) {
        const flag = match[1]!, shape = match[2] ?? match[3] ?? "", joiner = match[2] !== undefined ? "=" as const : " " as const;
        const seen = found.get(flag) ?? found.set(flag, { flag, shape, joiner, forms: [] }).get(flag)!;
        if (!seen.shape && shape) { seen.shape = shape; seen.joiner = joiner; }
        if (form && !seen.forms.includes(form)) seen.forms.push(form);
      }
    });
  }
  return [...found.values()];
}
/**
 * #1504 AC3: what each flag is for, one short line, kept beside the usage text it describes (never a second table keyed by peer). The two flags the standard itself defines
 * (`--json`, `--color`, `docs/design/cli-output.md`) keep their longer text; every other line is at most `FLAG_LINE` cells, so it fits beside the longest label at 80 columns.
 * Keys are flags or `<command> <flag>` overrides. External flags fall back to their forms. `test/help.test.ts` checks every local flag has a line.
 */
// used-by: test/help.test.ts
export const FLAG_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "export --read-only": "read event metadata without the daemon",
  "export --format": "jsonl for a read-only cursor export",
  "export --cursor": "resume using the previous trailer cursor",
  "structure --write": "write the initial or reduced baseline",
  "--json": "one JSON document on stdout, never colored",
  "--color": "auto, always or never; auto follows NO_COLOR, FORCE_COLOR and the terminal",
  // in many commands
  "--yes": "confirm without asking", "--full": "whole titles and every detail", "--verbose": "print every detail", "--ascii": "use ASCII markers", "--dry-run": "report what would happen, change nothing",
  "setup --action-policy-enabled": "machine default for new projects",
  "--preview": "show the change, save nothing", "--now": "apply a roster change now", "--apply": "write it; without this only a preview", "specs --apply": "reviewed plan digest for an exact instruction",
  "--reason": "why, recorded with the change", "--revision": "revision acted on; a stale one is refused", "--limit": "at most this many rows", "--since": "duration (7d, 24h, 90m) or ISO date",
  "--task": "task number it concerns", "--issue": "GitHub issue number", "--pr": "pull request number", "--repo": "repository as owner/name", "--peer": "this peer only", "--project": "project path or id",
  "--label": "label to use", "--model": "model alias or id to run with", "--class": "task class, such as implement", "--format": "jsonl or csv", "--list": "list instead of acting", "--confirm": "fingerprint that confirms this action",
  "--action": "the resolution to apply", "--by": "how to group the rows", "--file": "JSON file to read", "--id": "id hash of the item", "--cursor": "continue from this page token", "--variant": "variant id",
  "--attempt": "attempt id (ra-...)", "--task-created": "creation time of the task, in milliseconds", "--owner": "peer that owns the task", "--after": "wait for this task id (repeatable)", "--milestone": "milestone to use",
  // setup, init and sdlc
  "--alean": "add the alean CLI guide to AGENTS.md", "--no-alean": "remove the alean CLI guide",
  "--arev": "add the arev CLI guide to AGENTS.md", "--no-arev": "remove the arev CLI guide",
  "--require-fresh": "also fail on stale documents", "--base": "compare against this git ref", "--agents": "agents ahub up starts", "--research": "turn research records on", "--no-research": "turn research records off",
  "--undo": "remove only the hub's unmodified skill trees",
  "--exec": "executable to print: absolute path or self",
  "launch-line --command": "the launch as one string, never expanded",
  "--profile": "role profile or pack", "--sdlc": "SDLC mode: off, advise or enforce", "--required-checks": "CI check names that must pass", "--coordination": "advisory or turn-free", "--memory": "turn shared memory on",
  "--no-memory": "turn shared memory off", "--snapshots": "turn per-turn snapshots on", "--no-snapshots": "turn per-turn snapshots off", "--pi": "turn the Pi peer on", "--no-pi": "turn the Pi peer off",
  "--specs": "turn design specs on", "--no-specs": "turn design specs off", "--no-jcode-home": "skip Jcode home setup for this run only", "--spec-review": "how covering specs are reviewed", "--conductor": "the peer that conducts, or none", "--planner": "peers that plan",
  "--reviewer": "audit-only reviewer role holders, or person", "--track-config": "make shared hub configs visible to Git", "--no-track-config": "add ignore rules for shared hub configs", "--autonomy": "inherit the machine preset, or not",
  "--shadow": "hub-owned snapshots for a non-git folder", "--release-guard": "install the tag pre-push hook", "--focus": "area the survey looks at", "--review": "review scope: full, delta or none",
  "--reviewers": "number of reviewers", "--ci": "CI scope: full, focused or reuse", "--reserved": "reserve the card for this peer", "--unreserve": "clear the card's reservation", "--to": "version to upgrade to", "--all-stopped": "retarget every stopped project's runtime", "--recreate": "skip the option to keep attached sessions",
  "--version": "print the installed version",
  "--write-roadmap": "also refresh tracked roadmap files here", "--close-settled-issues": "also close settled issues (authority needed)",
  // daemon, agents and recovery
  "--unattended": "skip routine prompts, keep always-ask checks", "--runtime": "the runtime root this host serves", "--add-current": "add this project when the host starts", "--no-console": "do not enter the console", "--no-agents": "do not start the default agents", "--wait": "attach wait in seconds (default 15, max 600)", "--panels": "start in panels mode",
  "--no-pet": "turn the attention pet off", "--short": "print ahub!N only when action is needed", "--palette": "retired: run acon ui and open Mini", "pet --window": "retired: run acon ui and open Mini", "--close": "retired: no window is opened", "-f": "follow new lines",
  "--preview-managed-routes": "preview dot serving offline",
  "--remove-gateway-pin": "back up and remove local gateway pins",
  "--stale-anchors": "report stale memory symbol anchors", "--orphans": "inspect registrations whose root is gone", "--kill": "stop matching orphan hubs in scope", "--revoke": "withdraw a trusted version", "--pull": "add a pull kind, print its registration", "--latest": "read the newest release's table; person only",
  "--fresh-session": "record session loss and resume recovery", "--stop-and-archive": "stop its targets and archive the snapshot", "--print-command": "preview a launch (also --dry-run)", "--as": "name of the extra instance", "agy --print-command": "preview a fresh TUI only, no resume or --as", "agy --dry-run": "preview, no permission overrides or unattended",
  "--mode": "tui or headless", "--session-id": "session id to resume or pin", "--provider-profile": "Jcode provider profile to use", "--headless": "run without a terminal", "--backend": "Pi backend: auto, dgx or mlx",
  "--session-file": "Pi session file, excludes --session-id", "--replace-session": "person only, replace using --session-file", "--abandon-receipts": "list pending calls or confirm abandonment",
  "--route": "routing.toml route to use", "--group": "only this catalog group", "--no-thoughts": "hide the peer's reasoning lines",
  // messages, approvals and settings
  "--other": "add free text where allowed", "--instructed": "the person's quote the conductor acts on", "--unread": "only unread results", "--read": "mark one result read", "--read-all": "mark every result read",
  "--unread-last": "mark the latest read one unread", "--all-projects": "apply to every registered project", "--state": "only deliveries in this state", "projects --state": "state directory for the moved project",
  // tasks, roadmap, rooms and broker
  "--ready": "only tasks with nothing left to wait for", "--columns": "show the tasks as board columns", "--release": "only this release, by name", "--release-id": "only this release, by id", "--handoffs": "show work handed to other projects",
  "--path": "file the task touches (repeatable)", "--urgent": "mark the task urgent", "--needs-network": "keep it from a peer with no network", "--needs-worktree": "require a task worktree, hub-made if needed", "--backlog": "stage it in Backlog, unoffered",
  "--detail": "longer text of the task", "--sync": "sync handoff states from the targets", "--duplicate-ok": "file despite an open task, with a reason", "--key": "idempotency key (a UUID) for the handoff",
  "--role": "owner, reviewer or planner (assign only)", "--model-said": "what the model said about the claim", "--manifest": "synthesis manifest the verdict binds to", "--disposition": "resolved or qualified",
  "--superseded-by": "work that replaces this task", "--created": "task proposal time from export (person only)", "--title": "milestone title", "--outcome": "the outcome the milestone delivers", "--horizon": "now, next or later",
  "--order": "position among its siblings", "--target": "target date (YYYY-MM-DD) or none", "--parent": "parent milestone id, or none", "--write": "write the export to the caller's worktree", "--project-id": "id of the disposable project", "--receipt": "file to write the receipt to",
  "--timeout-ms": "time limit, 100 to 120000 ms", "--hostname": "interface to listen on", "--port": "port to listen on", "--public-url": "public ws or wss URL", "--state-dir": "directory for the relay's state", "smoke --live-test": "put before smoke to run the live check", "smoke --help": "show prerequisites and the live command",
  "--broker": "relay URL", "--accept": "request to accept", "--publish": "preview GitHub issues unless applying", "--name": "name to join the room under", "--roster": "signed roster to join with", "--frame": "digest of the incoming frame", "--source": "registered src: id (repeatable)", "roadmap --accept": "hold a proposed part as an intake draft",
  "--campaign": "campaign id", "--events-after": "continue its events after this number", "--plan": "plan hash to compare under", "--baseline": "baseline attempt id", "--approved": "only approved tasks",
  "--record": "AREV record ID (64 lowercase hex digits)", "arev --base": "base SHA (40 lowercase hex digits)", "arev --head": "head SHA (40 lowercase hex digits)",
  "--check": "measure the files now, mark changed ones", "--unmet": "criterion not met (repeatable)", "--head": "head commit SHA the verdict is for", "--findings": "review findings as a JSON array", "--security-pass": "security pass result as JSON",
  // history, reports and memory
  "--reset": "renew quota after a reset on the same account", "--switched": "renew quota after changing accounts",
  "--remember": "save an eligible answer for person review", "--resets-in": "when the window resets, such as 30m", "--window": "5h or week", "--root": "execution root reference as JSON", "--task-scope": "task the root is scoped to",
  "--nodes": "at most this many nodes", "--edges": "at most this many edges", "--bytes": "at most this many bytes", "--ref": "execution reference as JSON", "--from": "reference the link comes from, as JSON", "accounts --from": "account source (orca)",
  "--context": "also drop a Codex turn from its conversation", "--dogfood": "print the dogfood scorecard", "--dataset": "directory for the per-project datasets", "--arm": "label of the arm being run", "--repeat": "attempts per task",
  "--tasks": "run only these tasks (a,b)", "--addon": "declare an add-on: name=on or name=off", "--suite": "suite to compare", "--mixed": "compare across suites", "--tier": "short or long term", "--kind": "decision, contract, fail or finding", "--older-than": "only entries not changed for this many days",
  "--machine": "only entries from this machine", "--hops": "graph depth: 1 or 2", "--history": "include superseded and expired entries", "--ungrouped": "show individual same-task search hits", "--as-of": "memory as it stood at this time", "--remote": "private git remote to sync with",
  "--db": "claude-mem database to read", "--restart": "revisit rows skipped under an earlier policy", "--days": "older than this many days (default 90)", "--depends": "goal it depends on (repeatable)", "--shared": "share the goal across machines",
  "--force": "void other machines' claims", "--no-open": "print the link, do not open it", "--settings": "open with a settings session", "--stop": "stop the dashboard manager", "--hook": "run as a Claude Code hook; never blocks",
  // a flag one command uses for something other than its own entry
  "--all": "include everything, not the default subset", "sdlc --all": "also list settled tasks (the first 100)", "status --all": "every registered project", "ui --all": "the unified project dashboard", "reset --all": "archive the state directory instead", "queue --all": "include rows already settled",
  "learn --all": "include decided candidates", "learn --accepted": "the followed checklist lines and their status", "research --all": "every registered project", "goal --all": "include completed goals", "sdlc --mode": "off or advise", "sdlc --profile": "audit depth: quick or standard", "sdlc --auditor": "peer selected to report the audit",
  "sdlc --since": "git ref, or a date for metrics", "memory --since": "only entries since this ISO time", "memory --label": "name for this machine", "bench --memory": "memory state: off, claude-mem, native or both",
  "task --model": "model label the verdict was given under", "room --action": "accept or discard the application", "room --label": "label for your member", "room --confirm": "member fingerprint prefix",
  "worktrees --confirm": "fingerprint of the preview to run", "board --label": "only issues with this label", "board --milestone": "only issues of this milestone", "board --repo": "repository to import from", "goal --milestone": "milestone of the goal (repeatable)",
  "broker --owner": "owner fingerprint allowed (repeatable)", "releases --kind": "capture|coordinator-source|registry-install", "study --after": "campaign ID or numeric experiment cursor", "--live-test --project": "project to run the command in", "task --project": "project to hand the work to", "study --variant": "variant attempt ID (ra-...)",
  "task --revision": "refuse if the task has moved on", "agents --as": "kind name to write instead of the preset id", "study --revision": "revision of the evidence to read", "usage --by": "peer, task, issue, pr, release, day or model", "report --person-steps": "show person steps, repeats and waits", "report --by": "group by task", "check-path --peer": "peer to check for (defaults to claude)",
  "check-path --compile": "build the hook ahead of time (Bun 1.5.0+)",
};
/** The widest a flag's line may be, except the standard's two flags: it sits beside the longest label (30 cells and a gap) within 80 columns. */
// used-by: test/help.test.ts
export const FLAG_LINE = 46;
/** What `command` says its `flag` is for: its own entry first, then the flag's. */
// used-by: test/help.test.ts
export function flagDescription(command: string, flag: string): string | undefined {
  return FLAG_DESCRIPTIONS[`${command} ${flag}`] ?? FLAG_DESCRIPTIONS[flag];
}

/**
 * #1654 T2: a usage line broken only between its bracket groups. A word is an atom, and so is a whole `[...]`, `(...)` or `<...>` group however many spaces it holds; atoms fill a line greedily.
 * A group wider than a whole line is the one case that falls back to the plain word wrap, so nothing is ever dropped. `hang` is the continuation indent, as in `wrap`.
 */
function wrapUsage(usage: string, width: number, hang = 4): string[] {
  const atoms: string[] = [];
  let depth = 0, current = "";
  for (const char of usage.trim()) {
    if (char === "[" || char === "(" || char === "<") depth++;
    else if ((char === "]" || char === ")" || char === ">") && depth) depth--;
    if (/\s/.test(char) && !depth) { if (current) atoms.push(current); current = ""; continue; }
    current += char;
  }
  if (current) atoms.push(current);
  const lines: string[] = [];
  let line = "";
  const room = (indent: number) => width - indent;
  for (const atom of atoms) {
    const indent = lines.length ? hang : 0;
    if (!line) { line = atom; continue; }
    if (Bun.stringWidth(line + " " + atom) <= room(indent)) { line += " " + atom; continue; }
    lines.push(line); line = atom;
  }
  if (line) lines.push(line);
  // a group wider than the width cannot be kept whole: the plain word wrap breaks it inside the room it has, and every part gets the same indent
  return lines.flatMap((text, index) => {
    const indent = index ? hang : 0;
    return (Bun.stringWidth(text) <= room(indent) ? [text] : wrap(text, room(indent), 2)).map(part => " ".repeat(indent) + part);
  });
}

/** The words that name a form inside `ahub <command>`: `status` for `ahub sdlc status [task] | explain <task>`. Empty when the form has none (a bare command, or one that starts with an argument). */
function formLabel(usage: string): string {
  const rest = usage.replace(COMMAND, "").trim().split(/\s+/);
  const words: string[] = [];
  for (const word of rest) { if (!/^[a-z][a-z0-9-]*$/.test(word)) break; words.push(word); }
  return words.join(" ");
}
/**
 * `ahub help <command>` in the standard's shape (#1504): the usage forms, a short description, each flag on one line, examples, then the long text unchanged
 * (every usage form with its whole description) so nothing a form or flag says is lost. Lines are wrapped within `width`.
 */
function renderCommandHelp(width: number, ascii: boolean, command: string, model: readonly HelpEntry[]): Span[][] {
  const entries = model.filter(entry => helpCommands(entry).includes(command));
  if (!entries.length) return [];
  const report = new LayoutReport(width, ascii);
  report.section("Usage");
  for (const entry of entries) {
    const prefix = COMMAND.exec(entry.usage)?.[0] ?? "";
    const text = wrapUsage(entry.usage, width - 2, 4);
    report.append(text.map((line, index): Span[] => index === 0 ? [{ text: "  " }, { text: prefix, role: "accent" }, { text: line.slice(prefix.length) }] : [{ text: "  " + line }]));
  }
  const row = helpOverviewRows(model).find(item => item.name.split("|").includes(command));
  if (row) report.section("Description").note(row.summary, "value");
  const flags = helpFlags(command, model);
  if (flags.length) {
    report.section("Flags", String(flags.length));
    const labels = flags.map(item => item.shape ? `${item.flag}${item.joiner}${item.shape}` : item.flag);
    const column = Math.min(30, Math.max(...labels.map(label => Bun.stringWidth(label)))) + 2;
    flags.forEach((item, index) => {
      const label = labels[index]!, base = item.flag;
      const meaning = flagDescription(command, base) ?? (item.forms.length ? `in ${item.forms.length > 3 ? `${item.forms.slice(0, 3).join(", ")} and ${item.forms.length - 3} more` : item.forms.join(", ")}` : "");
      const room = width - 2 - column;
      if (Bun.stringWidth(label) + 2 > column || !meaning) {
        report.append([[{ text: "  " }, { text: label, role: "accent" }]]);
        if (meaning) for (const line of wrap(meaning, width - 2 - column, 0)) report.append([[{ text: " ".repeat(2 + column) + line }]]);
        return;
      }
      const lines = wrap(meaning, room, 0);
      report.append([[{ text: "  " }, { text: label, role: "accent" }, { text: " ".repeat(column - Bun.stringWidth(label)) + lines[0]! }]]);
      for (const line of lines.slice(1)) report.append([[{ text: " ".repeat(2 + column) + line }]]);
    });
  }
  const examples = [...(EXAMPLES[command] ?? []), ...nativeExample(command, model)];
  if (examples.length) {
    report.section("Examples");
    for (const example of examples) report.append(wrap(example, width - 2, 4).map((line, index): Span[] => [{ text: index === 0 ? "  " : "  " }, { text: line, role: index === 0 ? "accent" : "value" }]));
  }
  // #1654 T2: Details says what each form does and no longer repeats the usage (the Usage section above has every form whole) or the group name. A form is named by its leading words.
  report.section("Details");
  for (const entry of entries) {
    const label = formLabel(entry.usage);
    if (entries.length > 1 && label) report.append([[{ text: `  ${label}`, tone: "strong" }]]);
    const indent = entries.length > 1 && label ? 4 : 2;
    report.append(wrap(entry.description, width - indent, 0).map((text): Span[] => [{ text: " ".repeat(indent) + text }]));
  }
  return report.lines();
}

/**
 * Without a command, the overview. With one, `ahub help <command>` (renderCommandHelp), wrapped at word boundaries to the terminal width (80 to 100 columns);
 * an unknown command renders nothing.
 */
export function renderHelp(columns: number, color: boolean, command?: string, definitions?: readonly AdapterDefinition[], ascii = false): string {
  const width = Math.min(100, Math.max(80, columns || 80));
  const model = definitions === undefined ? HELP : helpEntries(definitions);
  // The overview is a fixed 80 columns (standard v1, Help): its rows are short, so a wider terminal gains nothing and every terminal reads the same text.
  if (command === undefined) return renderOverview(80, color, ascii, model);
  // #1504: one command is the standard's shape (usage, description, flags, examples) with the long text below it; an unknown command renders nothing.
  return renderCommandHelp(width, ascii, command, model).map(line => paint(line, color)).join("\n");
}

/**
 * `ahub help`: the standard's overview. One intro line, then each group (`▸ Group`) with `  <name>  <summary>` rows in two aligned columns, never wider than the
 * terminal (80 to 100 cells), then where the long text lives. Every command still appears; every usage form and flag is in `ahub help <command>`.
 */
function renderOverview(width: number, color: boolean, ascii: boolean, entries: readonly HelpEntry[]): string {
  const rows = helpOverviewRows(entries), column = Math.max(...rows.map(row => Bun.stringWidth(row.name))) + 2;
  const report = new LayoutReport(width, ascii);
  const out: Span[][] = wrap(`agent-hub ${VERSION}: Claude Code, Codex and Kimi as peers in one project directory`, width, 0).map(text => [{ text }]);
  out.push([{ text: "Usage: ahub <command> [args]   Details: ahub help <command>", role: "hint" }]);
  let section = "";
  for (const row of rows) {
    if (row.section !== section) { section = row.section; report.section(section); }
    const pad = " ".repeat(column - Bun.stringWidth(row.name));
    const summary = wrap(row.summary, width - 2 - column, 0);
    report.append([[{ text: "  " }, { text: row.name, role: "accent" }, { text: `${pad}${summary[0]!}` }]]);
    for (const more of summary.slice(1)) report.append([[{ text: " ".repeat(2 + column) + more }]]);
  }
  report.section("More").note("ahub help <command> shows every usage form and flag of one command; ahub --help and ahub -h print this overview", "value");
  // #1504 AC1: every section title, the first included, follows one blank line. The report only blanks between its own sections, so the gap after the intro lines is added here.
  return [...out, [], ...report.lines()].map(line => paint(line, color)).join("\n");
}

/** Split a usage at its top-level " | " only: a pipe inside [...] or <...> belongs to one alternative (`[--class <c> | <class>]`). */
function topLevelPieces(usage: string): string[] {
  // Blank out each bracketed or angled group (same length), split the blanked text at " | ", and cut the real usage at the same widths.
  const blanked = usage.replace(/\[[^\]]*\]|<[^>]*>|\([^)]*\)/g, group => " ".repeat(group.length));
  const pieces: string[] = [];
  let rest = usage;
  for (const part of blanked.split(" | ")) { pieces.push(rest.slice(0, part.length).trim()); rest = rest.slice(part.length + " | ".length); }
  return pieces;
}

/** The subcommand pieces a command documents, each with the words that name it: `ahub task show <id> | escalate <id>` has show and escalate. */
function subcommandPieces(command: string): { subs: string[]; usage: string }[] {
  return HELP.filter(entry => helpCommands(entry).includes(command)).flatMap(entry => {
    const prefix = COMMAND.exec(entry.usage)?.[0] ?? "";
    return topLevelPieces(entry.usage).map((piece, index) => {
      const body = index === 0 ? piece.slice(prefix.length).trim() : piece;
      const token = body.split(/\s/)[0]!.replace(/[\[\]]/g, "");
      return { subs: token.split("|").filter(word => /^[a-z][a-z0-9-]*$/.test(word)), usage: `ahub ${command} ${body}` };
    });
  });
}

/** #1433: whether the help lists `ahub <command> <sub>`, so `ahub <command> <sub> --help` asks for help instead of running it. Free text is never a listed subcommand: `ahub say try ls -h` stays a message. */
export function listsSubcommand(command: string, sub: string): boolean {
  return subcommandPieces(command).some(piece => piece.subs.includes(sub));
}

/** The documented usage line of one subcommand, for a refusal that names it. */
export function subcommandUsage(command: string, sub: string): string | undefined {
  return subcommandPieces(command).find(piece => piece.subs.includes(sub))?.usage;
}

/** Body-free configured command guidance; no native argv or environment values enter help. */
export function configuredAcpHelp(kind: string): string {
  return `ahub ${kind} [--mode headless] [--as <instance>] [--session-id <id>] [--print-command | --dry-run]\nConfigured ACP runs headless through the hub, with native permissions and NO hub sandbox.\nDeclare it in untracked .agenthub/config.local.json, restart the hub, then enable roster.${kind}.\nPreview withholds native argv and starts nothing. Native/model overrides and --unattended are refused.`;
}
