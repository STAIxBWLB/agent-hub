import { fileURLToPath } from "node:url";

export const isCompiledCli = import.meta.dir.startsWith("/$bunfs/");

/** Runnable Bun for source-only helpers whose argv is deliberately not ahub argv. */
export function bunCommand(): string | undefined {
  return isCompiledCli ? Bun.which("bun") ?? undefined : process.execPath;
}

export function currentRuntimeRoot(sourceRoot: string): string {
  return isCompiledCli ? process.execPath : sourceRoot;
}

export function mcpServerCommand(command: string, args: readonly string[]): { command: string; args: string[] } {
  return isCompiledCli ? { command: process.execPath, args: ["mcp-server"] } : { command, args: [...args] };
}

export function selfCommand(args: readonly string[], sourceEntry?: string): [command: string, ...args: string[]] {
  if (isCompiledCli) return [process.execPath, ...args];
  return [process.execPath, sourceEntry ?? fileURLToPath(new URL("./main.ts", import.meta.url)), ...args];
}
