// A fixture agent TUI for #1809 AC4: it does what a person's CLI does with a registered MCP server. It starts the hub's bridge (the same entry the plugin bundle is built from) with the environment it was given, lists the bridge's tools, calls hub_inbox and hub_task_list, and writes what it saw to the path in argv[2].
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2]!;
const entry = join(import.meta.dir, "../../src/adapters/claude-channel.ts");
const child = Bun.spawn([process.execPath, entry], { cwd: process.cwd(), env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
let diagnostics = "", buffer = "", sequence = 0;
const waiting = new Map<number, (value: any) => void>();
void (async () => { for await (const data of child.stderr) diagnostics += Buffer.from(data).toString(); })();
void (async () => {
  for await (const data of child.stdout) {
    buffer += Buffer.from(data).toString();
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      const value = JSON.parse(line), receive = waiting.get(value.id);
      if (receive) { waiting.delete(value.id); receive(value); }
    }
  }
})();
const send = (value: unknown) => child.stdin.write(JSON.stringify(value) + "\n");
const rpc = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
  const id = ++sequence, timer = setTimeout(() => reject(new Error(`${method} timed out: ${diagnostics}`)), 5000);
  waiting.set(id, value => { clearTimeout(timer); resolve(value); });
  send({ jsonrpc: "2.0", id, method, params });
});
const text = (reply: any): string => (reply.result?.content ?? []).map((part: any) => part.text ?? "").join("");
await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "pull-tui-fixture", version: "1" } });
send({ jsonrpc: "2.0", method: "notifications/initialized" });
for (let i = 0; i < 300 && !/connected to hub as/.test(diagnostics) && !/not started by the hub/.test(diagnostics); i++) await Bun.sleep(10);
// a message may arrive after the attach: read the inbox until something waits, for at most a few seconds
let inbox = await rpc("tools/call", { name: "hub_inbox", arguments: {} });
for (let i = 0; i < 100 && text(inbox).startsWith("(no queued"); i++) { await Bun.sleep(50); inbox = await rpc("tools/call", { name: "hub_inbox", arguments: {} }); }
const status = await rpc("tools/call", { name: "hub_task_list", arguments: {} });
writeFileSync(out, JSON.stringify({ peer: process.env.AGENTHUB_PEER_ID ?? null, connected: /connected to hub as "([^"]+)"/.exec(diagnostics)?.[1] ?? null,
  inbox: { error: inbox.result?.isError === true || inbox.error !== undefined, text: text(inbox) }, status: { error: status.result?.isError === true || status.error !== undefined, text: text(status) }, diagnostics }));
child.stdin.end();
await child.exited;
