import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { managedServingAliases } from "../adapters/definitions/native-config-defaults.ts";
import type { CommandContext } from "./command-context.ts";
import { loadConfig } from "../hub/config.ts";
import { loadRouting } from "../hub/routing.ts";
import { OmniRoute } from "../omniroute/client.ts";

// Report input positions, never user paths, key locations, CLI stderr or arbitrary overrides.
// This command does not connect to a daemon or a gateway, even to check its inventory.
export async function managedRoutesPreview(roots: string[], context: CommandContext): Promise<void> {
  const options = context.outputOptions();
  if (!roots.length || roots.length > 32 || roots.some(r => !r || r.startsWith("-"))) {
    return context.fail("usage: ahub doctor --preview-managed-routes <project-dir>... [--json] (1 to 32 projects)");
  }
  const projects = [];
  for (const [index, dir] of roots.entries()) {
    const root = resolve(dir);
    try {
      if (!lstatSync(join(root, ".agenthub")).isDirectory()) throw new Error("missing project");
      const config = loadConfig(root), routing = loadRouting(root);
      const omni = new OmniRoute(config.omniroute);
      const { source } = omni.gatewayStatus();
      const aliases = managedServingAliases(config, routing.local.fixed_model);
      const row = { index, source, pinned: source === "project" || source === "env", aliases };
      if (!omni.managed) projects.push({ ...row, state: "legacy" });
      else {
        const preview = await omni.managed.preview().catch(() => undefined);
        projects.push(preview ? { ...row, ...preview, state: "pending" }
          : { ...row, state: "unavailable", remedy: "Check grant, effective pin, dot adoption and profile checksums" });
      }
    } catch {
      projects.push({ index, state: "unavailable", remedy: "Check project configuration and routing" });
    }
  }
  if (options.json) return console.log(JSON.stringify({ projects }, null, 2));
  const lines: string[] = [];
  for (const project of projects) {
    const source = "source" in project ? project.source : "unknown";
    lines.push(`Project ${project.index + 1}  ${project.state}  ${source}`);
    if ("remedy" in project && project.remedy) lines.push(project.remedy);
    if ("aliases" in project && project.aliases) {
      for (const [alias, role] of Object.entries(project.aliases)) lines.push(`  ${alias} -> ${role}`);
    }
    if ("routes" in project) {
      lines.push(`  ${project.gateway}  inventory unchecked`);
      for (const [alias, route] of Object.entries(project.routes)) {
        lines.push(`  ${alias} -> ${route.combo} (${route.targets.map(t => t.profile).join(", ")})`);
      }
    }
  }
  context.printOutput(lines.map(text => [{ text }]), options.color);
}
