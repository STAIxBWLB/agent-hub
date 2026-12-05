import { realPath, type ProjectContext } from "../hub/project.ts";
import { registeredProjects } from "../hub/registry.ts";

// A companion passes the workspace root. Resolve only exact registry entries, without invoking Git.
export function launchLineProject(selector?: string): ProjectContext {
  const projects = registeredProjects();
  const byId = selector && projects.find(project => project.id === selector);
  if (byId) return byId;
  const root = realPath(selector ?? process.cwd());
  const project = projects.find(entry => entry.root === root);
  if (!project) throw new Error("workspace is not a registered hub project; run ahub up from its root before requesting a launch line");
  return project;
}
