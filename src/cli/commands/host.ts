import { realPath } from "../../hub/project.ts";
import { launchHostedProject } from "../../hub/lifecycle.ts";
import { askHost, claimHostSocket, Host } from "../../hub/host.ts";
import { Registry } from "../../hub/registry.ts";
import { warnLine } from "../warn-line.ts";
import { currentRuntimeRoot } from "../self-command.ts";
import { resolve } from "node:path";
import type { CommandContext } from "../command-context.ts";

/** #1779 T3a: `ahub host --runtime <root> [--add-current] [--unattended]`, started by `ahub up` for a project with `host.shared`. Internal, like `ahub daemon`. */
export async function run({ args, registeredProject, unattendedEnv }: CommandContext) {
  const at = args.indexOf("--runtime");
  const runtimeArg = at >= 0 ? args[at + 1] : undefined;
  if (!runtimeArg || runtimeArg.startsWith("--")) { warnLine("ahub host needs --runtime <root>"); process.exit(2); }
  const runtimeRoot = realPath(resolve(runtimeArg));
  // A host serves exactly the runtime it is running from: projects of another runtime belong to that runtime's host.
  if (runtimeRoot !== realPath(currentRuntimeRoot(resolve(import.meta.dir, "../../..")))) { warnLine("ahub host: --runtime is not the runtime this process runs from"); process.exit(2); }
  const unattended = unattendedEnv || args.includes("--unattended");
  const log = (line: string) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
  const host = new Host({ log, launch: (project, options) => launchHostedProject(project, { ...options, env: process.env }) });
  const registry = new Registry();
  try {
    const socket = await claimHostSocket(host, runtimeRoot, registry);
    if (!socket.served) {
      // Another host holds this runtime: join it while it answers, or fail closed and name the holder.
      if (!args.includes("--add-current")) { warnLine(`another host (pid ${socket.holderPid}) already serves this runtime`, "stop it first, or add projects through ahub up"); process.exit(1); }
      const project = registeredProject();
      let reply = await askHost(runtimeRoot, { op: "add", project, unattended });
      for (let attempt = 0; !reply && attempt < 20; attempt++) { await Bun.sleep(250); reply = await askHost(runtimeRoot, { op: "add", project, unattended }); }
      if (!reply?.ok) {
        warnLine(`the host of this runtime (pid ${socket.holderPid}) did not add the project: ${reply && !reply.ok ? reply.error : "no answer"}`, "wait for it to finish starting and run ahub up again, or stop that host");
        process.exit(1);
      }
      return;
    }
    host.install();
    try {
      if (args.includes("--add-current")) await host.add(registeredProject(), unattended);
    } catch (error) {
      warnLine(`host could not start its first project: ${(error as Error).message}`);
      await host.stopAll();
    }
    await host.done;
    socket.served.close();
  } finally { registry.close(); }
}
