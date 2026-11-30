import { attachWatch } from "../watch.ts";
import { resolveColor, streamEnv } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect, peerDefinition } = context;
  const fail: CommandContext["fail"] = context.fail;
  const peer = args[0];
  if (typeof peer !== "string" || !peerDefinition(peer)?.capabilities?.watch) fail("usage: ahub watch kimi|qwen [--no-thoughts] [--color=auto|always|never]");
  if (args.slice(1).some(arg => arg !== "--no-thoughts" && !/^--color=(auto|always|never)$/.test(arg))) fail("unsupported watch option");
  const color = resolveColor(args.find(arg => arg.startsWith("--color="))?.slice(8), streamEnv(!!process.stdout.isTTY), "ahub");
  if (color instanceof Error) fail(color.message);
  const hub = await connect();
  const input = process.stdin;
  const raw = !!input.isRaw;
  let leave = () => {};
  const closed = new Promise<void>(resolve => { leave = resolve; });
  const key = (chunk: Buffer) => { if (chunk.includes(3) || chunk.toString().includes("q")) leave(); };
  hub.onClose = leave;
  process.on("SIGINT", leave);
  try {
    await attachWatch(hub, peer, line => console.log(line), { columns: () => process.stdout.columns || 80, color, noThoughts: args.includes("--no-thoughts") });
    if (input.isTTY) { input.setRawMode(true); input.on("data", key); input.resume(); }
    await closed;
  } finally {
    input.off("data", key); process.off("SIGINT", leave);
    if (input.isTTY) input.setRawMode(raw);
    input.pause(); hub.close();
  }
}
