import { parseResultsArgs } from "../results-args.ts";
import { renderAnswerReceipt, renderResults } from "../answer-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect, outputOptions, printOutput } = context;
    const fail: CommandContext["fail"] = context.fail;
    const options = outputOptions();
    const parsed = parseResultsArgs(args.filter(arg => arg !== "--json" && !arg.startsWith("--color=") && arg !== "--full"));
    if (!parsed.ok) return fail(parsed.error);
    const request = parsed.value;
    const hub = await connect();
    try {
      if (request.action === "read") {
        const reply = await hub.request({ t: "result_seen", id: request.id, surface: "terminal" });
        if (reply.ok === false) return fail(String(reply.error ?? "the result could not be marked read"));
        return options.json ? console.log(JSON.stringify({ ok: true, id: request.id, read: true })) : printOutput(renderAnswerReceipt({ kind: "read", id: request.id }), options.color);
      }
      if (request.action === "read-all" || request.action === "unread-last") {
        const reply = await hub.request({ t: "results", action: request.action, surface: "terminal" });
        if (reply.ok === false) return fail(String(reply.error ?? "the receipt could not be written"));
        if (options.json) return console.log(JSON.stringify(request.action === "read-all" ? { ok: true, marked: reply.marked } : { ok: true, unread: reply.unread }));
        return printOutput(renderAnswerReceipt(request.action === "read-all" ? { kind: "read-all", marked: reply.marked } : { kind: "unread-last", unread: reply.unread }), options.color);
      }
      const reply = await hub.request({ t: "results", unread: request.unread });
      if (reply.ok === false) return fail(String(reply.error ?? "results are unavailable"));
      const rows = Array.isArray(reply.results) ? reply.results : [];
      if (options.json) return console.log(JSON.stringify(rows, null, 2));
      printOutput(renderResults({ rows, unread: request.unread, more: Number(reply.more) }), options.color);
    } finally { hub.close(); }
  }
