import { isBuiltinAdapterKind } from "../../adapters/definitions/native-help.ts";
import { asciiMarkers, resolveColor, streamEnv } from "../console-state.ts";
import { renderHelp, configuredAcpHelp } from "../help.ts";
import type { CommandContext } from "../command-context.ts";

export function run(context: CommandContext) {
  const { args, asksHelp, projectCatalog } = context;
  const fail: CommandContext["fail"] = context.fail;
  const color = resolveColor(undefined, streamEnv(!!process.stdout.isTTY), "ahub") === true;
  const topic = asksHelp(args[0]) ? undefined : args[0];
  const text = topic && !isBuiltinAdapterKind(topic) && projectCatalog.definitionOf(topic)?.start.daemonPort === "configured-print"
    ? `ahub ${topic} [--mode headless] [--print-command | --dry-run]\nConfigured print runs one sandboxed process per public advisory request. Declare it in untracked .agenthub/config.local.json, restart the hub, then enable roster.${topic}.`
    : topic && !isBuiltinAdapterKind(topic) && projectCatalog.definitionOf(topic)?.permission.genericAcp !== undefined
    ? configuredAcpHelp(topic) : renderHelp(process.stdout.columns ?? 80, color, topic, undefined, asciiMarkers(process.env, args.includes("--ascii")));
  if (!text) fail(`unknown command "${topic}"; run ahub help`);
  console.log(text);
}
