import type { CommandContext } from "./command-context.ts";

type Loader = () => Promise<{ run(context: CommandContext): void | Promise<void> }>;

export const commandLoaders: Readonly<Partial<Record<string, Loader>>> = Object.freeze({
  upgrade: () => import("./commands/upgrade.ts"),
  restart: () => import("./commands/restart.ts"),
  "recovery-run": () => import("./commands/recovery-run.ts"),
  help: () => import("./commands/help.ts"),
  projects: () => import("./commands/projects.ts"),
  manager: () => import("./commands/manager.ts"),
  init: () => import("./commands/init.ts"),
  daemon: () => import("./commands/daemon.ts"),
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
