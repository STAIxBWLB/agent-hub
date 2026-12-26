import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../hub/config.ts";
import { loadRouting } from "../hub/routing.ts";
import { OmniRoute } from "../omniroute/client.ts";

const role = (model: string) => model === "coding" || model === "fast" ? model : "explicit";

// Report input positions, never user paths, key locations, CLI stderr or arbitrary overrides.
// This command does not connect to a daemon or a gateway, even to check its inventory.
export async function managedRoutesPreview(roots: string[]): Promise<void> {
  if (!roots.length || roots.length > 32 || roots.some(r => !r || r.startsWith("-"))) {
    throw new Error("usage: ahub doctor --preview-managed-routes <project-dir>... (1 to 32 projects)");
  }
  const projects = [];
  for (const [index, dir] of roots.entries()) {
    const root = resolve(dir);
    try {
      if (!lstatSync(join(root, ".agenthub")).isDirectory()) throw new Error("missing project");
      const config = loadConfig(root), routing = loadRouting(root);
      const omni = new OmniRoute(config.omniroute);
      const { source } = omni.gatewayStatus();
      const aliases = { "dgx/coding": role(config.pi.dgx_coding), "dgx/fast": role(config.pi.dgx_fast),
        local: role(routing.local.fixed_model) };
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
  console.log(JSON.stringify({ projects }, null, 2));
}
