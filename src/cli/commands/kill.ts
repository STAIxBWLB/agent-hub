import { stopProject } from "../../hub/lifecycle.ts";
import { renderLifecycleReceipt } from "../reset-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { hubManifest, matchingProject, printOutput } = context;
    const fail: CommandContext["fail"] = context.fail;
    const project = matchingProject();
    if (!project) {
      if (!hubManifest()) return printOutput(renderLifecycleReceipt({ lines: ["hub is not running"] }), false);
      fail("hub has no matching registration; use its matching CLI to stop it before upgrading");
    }
    await stopProject(project);
    printOutput(renderLifecycleReceipt({ lines: ["hub stopped"] }), false);
  }
