import { projectRoot } from "../hub/project.ts";
import { shellQuote } from "../primitives.ts";
import { terminalText } from "./console-state.ts";

/** Only called for an explicit selector. The CLI has already changed directories. */
export function projectNotice(invokedFrom: string, selected: string): string {
  try {
    if (projectRoot(invokedFrom) === selected) return "";
  } catch {
    // The invocation directory may have disappeared. Keep the daemon's error and identify its target.
  }
  return "\nCommands apply to project " + shellQuote(terminalText(selected).replaceAll("\n", "\\n"));
}
