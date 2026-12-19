import { hubHome, realPath, withDeclaredState, type ProjectContext } from "../hub/project.ts";
import { registeredProjects } from "../hub/registry.ts";

// A companion passes the workspace root. Resolve only exact registry entries, without invoking Git; the declaration then
// outranks the row's own state directory, exactly as it does for every other selector form.
export function launchLineProject(selector?: string, env: NodeJS.ProcessEnv = process.env): ProjectContext {
  const projects = registeredProjects(hubHome(env));
  const byId = selector && projects.find(project => project.id === selector);
  const matched = byId || projects.find(entry => entry.root === realPath(selector ?? process.cwd()));
  if (!matched) throw new Error("workspace is not a registered hub project; run ahub up from its root before requesting a launch line");
  return withDeclaredState(matched, env);
}
