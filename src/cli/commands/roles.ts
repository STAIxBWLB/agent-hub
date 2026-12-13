import { hubGitSync } from "../../hub/git.ts";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { ControlClient } from "../../hub/control-client.ts";
import { projectContext, realPath } from "../../hub/project.ts";
import { renderRoles, rolesView } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { connect, cwd, identity, outputArguments, outputOptions, printOutput, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    const options = outputOptions();
    if (outputArguments().length) fail("usage: ahub roles [--json]");
    // A task worktree has no .agenthub of its own, and projectContext deliberately never joins it to the main checkout's hub (#604). This read changes nothing,
    // so a linked worktree with no hub of its own reads the main worktree's hub, under the same identity.
    let target = { root: cwd, stateDir };
    if (!existsSync(join(cwd, ".agenthub"))) {
      const common = hubGitSync(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", timeout: 3000 });
      const main = common.status === 0 ? dirname(common.stdout.trim()) : undefined;
      if (main && realPath(main) !== cwd && existsSync(join(main, ".agenthub"))) target = projectContext(main);
    }
    const hub = target.root === cwd ? await connect() : await ControlClient.connect(target.stateDir, identity.role === "tools"
      ? { role: "tools", peer: identity.peer, projectRoot: target.root } : { role: "console", projectRoot: target.root }, 3000);
    try {
      const { status } = await hub.request({ t: "status" });
      const view = rolesView(status);
      if (options.json) return console.log(JSON.stringify(view, null, 2));
      printOutput(renderRoles(view, options.columns, typeof status?.version === "string" ? status.version : undefined), options.color);
    } finally { hub.close(); }
  }
