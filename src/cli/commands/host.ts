import { realPath } from "../../hub/project.ts";
import { launchHostedProject } from "../../hub/lifecycle.ts";
import { askHost, Host, serveHost } from "../../hub/host.ts";
import { warnLine } from "../warn-line.ts";
import { resolve } from "node:path";
import type { CommandContext } from "../command-context.ts";

/** #1779 T3a: `ahub host --runtime <root> [--add-current] [--unattended]`, started by `ahub up` for a project with `host.shared`. Internal, like `ahub daemon`. */
export async function run({ args, registeredProject, unattendedEnv }: CommandContext) {
  const at = args.indexOf("--runtime");
  const runtimeArg = at >= 0 ? args[at + 1] : undefined;
  if (!runtimeArg || runtimeArg.startsWith("--")) { console.error("ahub host needs --runtime <root>"); process.exit(2); }
  const runtimeRoot = realPath(resolve(runtimeArg));
  // A host serves exactly the runtime it is running from: projects of another runtime belong to that runtime's host.
  if (runtimeRoot !== realPath(resolve(import.meta.dir, "../../.."))) { console.error("ahub host: --runtime is not the runtime this process runs from"); process.exit(2); }
  const unattended = unattendedEnv || args.includes("--unattended");
  const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);
  // A second host for one runtime would take over the first one's socket; join the one that answers instead.
  if (args.includes("--add-current") && await askHost(runtimeRoot, { op: "ping" })) {
    const reply = await askHost(runtimeRoot, { op: "add", project: registeredProject(), unattended });
    if (!reply?.ok) { warnLine(`the host of this runtime did not add the project: ${reply && !reply.ok ? reply.error : "no answer"}`); process.exit(1); }
    return;
  }
  const host = new Host({ log, launch: (project, options) => launchHostedProject(project, { ...options, env: process.env }) });
  host.install();
  const server = serveHost(host, runtimeRoot);
  try {
    if (args.includes("--add-current")) await host.add(registeredProject(), unattended);
  } catch (error) {
    warnLine(`host could not start its first project: ${(error as Error).message}`);
    await host.stopAll();
  }
  await host.done;
  server.close();
}
