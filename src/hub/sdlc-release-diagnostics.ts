import { terminalText } from "../cli/console-state.ts";

export function releaseDiagnostic(message: string): string {
  return terminalText(message);
}
