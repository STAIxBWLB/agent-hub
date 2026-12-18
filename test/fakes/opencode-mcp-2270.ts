import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

// Disposable read-only MCP tool. Only the tool knows the result token.
const [, , marker, token] = process.argv;
if (!marker || !token || process.env.AGENTHUB_HOME) throw new Error("isolated tool arguments required");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  if (method === "initialize") reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1.0.0" } });
  else if (method === "tools/list") reply({ tools: [{
    name: "lookup", description: "Read the disposable fixture token", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  }] });
  else if (method === "tools/call" && params.name === "lookup" && params.arguments.key === "fixture") {
    appendFileSync(marker, "lookup\n");
    reply({ content: [{ type: "text", text: token }] });
  } else reply({});
}
