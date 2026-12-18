import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Portable ACP control for CI. The opt-in native leg replaces this process entirely.
const [, , url, proof, command] = process.argv;
if (command !== "acp" || !url?.startsWith("http://127.0.0.1:") || process.env.AGENTHUB_HOME) throw new Error("expected isolated acp");
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const saved = "fixture-session";
let server: { command: string; args: string[] };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const answer = (result: object) => send({ id, result });
  if (method === "initialize") answer({ protocolVersion: 1, agentInfo: { name: "OpenCode", version: "0.0.0-fixture" }, agentCapabilities: { loadSession: true } });
  else if (method === "session/new") {
    server = params.mcpServers[0];
    answer({ sessionId: saved });
  } else if (method === "session/load") {
    // Independent of the requested ID. Never copy the request into the proof.
    answer({ configOptions: [], ...(proof === "missing" ? {} : { sessionId: proof === "exact" ? saved : proof === "empty" ? "" : "unrelated" }) });
  } else if (method === "session/prompt") {
    const client = new Client({ name: "offline-control", version: "1.0.0" });
    await client.connect(new StdioClientTransport(server!));
    try {
      const tools = (await client.listTools()).tools.map(tool => ({ type: "function", function: tool }));
      const messages = [{ role: "user", content: params.prompt[0].text }];
      const ask = async () => {
        const response = await fetch(url + "/chat/completions", { method: "POST", body: JSON.stringify({ tools, messages, stream: true }) });
        const first = (await response.text()).split("\n")[0]!;
        return JSON.parse(first.slice("data: ".length)).choices[0].delta;
      };
      const call = (await ask()).tool_calls[0].function;
      const result = await client.callTool({ name: call.name, arguments: JSON.parse(call.arguments) });
      messages.push({ role: "tool", content: JSON.stringify(result.content) });
      const content = (await ask()).content;
      send({ method: "session/update", params: { sessionId: saved, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: content } } } });
    } finally { await client.close(); }
    answer({ stopReason: "end_turn" });
  } else if (id !== undefined) answer({});
}
