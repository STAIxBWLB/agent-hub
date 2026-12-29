import type { NativeCliDispatchEntry } from "../adapters/definitions/native-cli-entry-types.ts";
import type { CommandContext, SdlcReceiptOutput } from "./command-context.ts";

type Loader = () => Promise<{ run(context: CommandContext, receiptOutput?: SdlcReceiptOutput): void | Promise<void> }>;

const commandLoaders: Readonly<Partial<Record<string, Loader>>> = Object.freeze({
  ui: () => import("./commands/ui.ts"),
  setup: () => import("./commands/setup.ts"),
  sdlc: () => import("./commands/sdlc.ts"),
  down: () => import("./commands/down.ts"),
  doctor: () => import("./commands/doctor.ts"),
  recovery: () => import("./commands/recovery.ts"),
  up: () => import("./commands/up.ts"),
  backlog: () => import("./commands/backlog.ts"),
  roadmap: () => import("./commands/roadmap.ts"),
  structure: () => import("./commands/structure.ts"),
  study: () => import("./commands/study.ts"),
  task: () => import("./commands/task.ts"),
  permission: () => import("./commands/permission.ts"),
  autonomy: () => import("./commands/autonomy.ts"),
  settings: () => import("./commands/settings.ts"),
  permit: () => import("./commands/permit.ts"),
  answer: () => import("./commands/answer.ts"),
  results: () => import("./commands/results.ts"),
  pet: () => import("./commands/pet.ts"),
  roles: () => import("./commands/roles.ts"),
  status: () => import("./commands/status.ts"),
  "launch-line": () => import("./commands/launch-line.ts"),
  logs: () => import("./commands/logs.ts"),
  export: () => import("./commands/export.ts"),
  bench: () => import("./commands/bench.ts"),
  memory: () => import("./commands/memory.ts"),
  goal: () => import("./commands/goal.ts"),
  research: () => import("./commands/research.ts"),
  report: () => import("./commands/report.ts"),
  specs: () => import("./commands/specs.ts"),
  worktrees: () => import("./commands/worktrees.ts"),
  usage: () => import("./commands/usage.ts"),
  instructed: () => import("./commands/instructed.ts"),
  "instruction-hook": () => import("./commands/instruction-hook.ts"),
  facts: () => import("./commands/facts.ts"),
  "check-path": () => import("./commands/check-path.ts"),
  turns: () => import("./commands/turns.ts"),
  undo: () => import("./commands/undo.ts"),
  kill: () => import("./commands/kill.ts"),
  reset: () => import("./commands/reset.ts"),
  role: () => import("./commands/role.ts"),
  agents: () => import("./commands/agents.ts"),
  accounts: () => import("./commands/accounts.ts"),
  upgrade: () => import("./commands/upgrade.ts"),
  restart: () => import("./commands/restart.ts"),
  "recovery-run": () => import("./commands/recovery-run.ts"),
  help: () => import("./commands/help.ts"),
  projects: () => import("./commands/projects.ts"),
  manager: () => import("./commands/manager.ts"),
  init: () => import("./commands/init.ts"),
  daemon: () => import("./commands/daemon.ts"),
  host: () => import("./commands/host.ts"),
  console: () => import("./commands/console.ts"),
  guidance: () => import("./commands/guidance.ts"),
  lineage: () => import("./commands/lineage.ts"),
  model: () => import("./commands/model.ts"),
  models: () => import("./commands/models.ts"),
  say: () => import("./commands/say.ts"),
  queue: () => import("./commands/queue.ts"),
  watch: () => import("./commands/watch.ts"),
  tail: () => import("./commands/tail.ts"),
  budget: () => import("./commands/budget.ts"),
  release: () => import("./commands/release.ts"),
  releases: () => import("./commands/releases.ts"),
  smoke: () => import("./commands/smoke.ts"),
  room: () => import("./commands/room.ts"),
  broker: () => import("./commands/broker.ts"),
  source: () => import("./commands/source.ts"),
  schedule: () => import("./commands/schedule.ts"),
  capabilities: () => import("./commands/capabilities.ts"),
  learn: () => import("./commands/learn.ts"),
  intake: () => import("./commands/intake.ts"),
  deliverables: () => import("./commands/deliverables.ts"),
  board: () => import("./commands/board.ts"),
  arev: () => import("./commands/arev.ts"),
  review: () => import("./commands/review.ts"),
  remember: () => import("./commands/remember.ts"),
  ask: () => import("./commands/ask.ts"),
  route: () => import("./commands/route.ts"),
  pause: () => import("./commands/pause.ts"),
  resume: () => import("./commands/resume.ts"),
  stop: () => import("./commands/stop.ts"),
  peer: () => import("./commands/peer.ts"),
  title: () => import("./commands/title.ts"),
  roster: () => import("./commands/roster.ts"),
  completion: () => import("./commands/completion.ts"),
  "--version": () => import("./commands/version.ts"),
  version: () => import("./commands/version.ts"),
});

/** Resolve built-in commands and native entry keys without importing a command body. */
export function commandLoader(name: string, nativeEntries: readonly NativeCliDispatchEntry[]): Loader | undefined {
  if (Object.hasOwn(commandLoaders, name)) return commandLoaders[name];
  const native = nativeEntries.find(entry => entry.command === name);
  if (!native) return undefined;
  return async () => {
    const { runNative } = await import("./commands/native.ts");
    return { run: context => runNative(context, native) };
  };
}

type Refuse = (message: string) => never;
export function selectCommand(raw: readonly string[], fail: Refuse,
  repeatedProject: (fail: Refuse) => never, missingProject: (fail: Refuse) => never): { argv: string[]; selector?: string; liveTest: boolean; given: string } {
  const argv = [...raw];
  let selector: string | undefined;
  let liveTest = false;
  while (argv[0] === "--project" || argv[0] === "--live-test") {
    if (argv.shift() === "--live-test") {
      if (liveTest) fail("--live-test may appear only once");
      liveTest = true;
    } else {
      if (selector !== undefined) repeatedProject(fail);
      selector = argv.shift();
      if (!selector || selector.startsWith("--")) missingProject(fail);
    }
  }
  return { argv, selector, liveTest, given: argv[0] ?? "help" };
}
