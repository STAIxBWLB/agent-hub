import { isPermissionMode } from "../../hub/permission-mode.ts";
import { refuseNeverAskWithoutYes } from "../commands/shared-refusals.ts";
import { permissionBoundary } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect, localDeclarations, warn } = context;
    const fail: CommandContext["fail"] = context.fail;
    const positional = args.filter(arg => arg !== "--yes");
    const [peer, mode] = positional;
    if (positional.length > 2 || positional.some(arg => arg.startsWith("--")) || (mode !== undefined && !isPermissionMode(mode))) fail("usage: ahub permission [<peer> [ask|ask-when-needed|never-ask]] [--yes]");
    if (mode === "never-ask" && !args.includes("--yes")) refuseNeverAskWithoutYes(fail);
    const { scope: permissionScope, error: permissionScopeError } = localDeclarations();
    if (mode === "never-ask" && peer) warn(`never-ask: ${permissionBoundary(peer, permissionScope.instances, permissionScope.catalog)}: approval prompts are disabled${permissionScopeError ? ` (project config unreadable: ${permissionScopeError})` : ""}`);
    const hub = await connect();
    try {
      const reply = await hub.request({ t: "permission", ...(peer ? { peer } : {}), ...(mode ? { mode, confirmed: args.includes("--yes") } : {}) }, 35_000);
      if (reply.ok === false) {
        const error = String(reply.error ?? "permission request refused");
        fail(/unknown (?:control )?(?:message|request|command)(?:\b|:)|this hub does not know "permission"/i.test(error) ? `${error}; upgrade the running hub to use ahub permission` : error);
      }
      if (reply.peers) for (const [id, value] of Object.entries(reply.peers)) console.log(`${id}: ${value}`);
      else console.log(`${peer}: ${reply.permissionMode}`);
      if (typeof reply.note === "string" && reply.note) console.log(reply.note);
    } finally { hub.close(); }
  }
