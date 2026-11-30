import { parseAnswerArgs } from "../answer-args.ts";
import { asciiMarkers } from "../console-state.ts";
import { renderAnswerReceipt, renderQuestions } from "../answer-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect, outputOptions, printOutput } = context;
    const fail: CommandContext["fail"] = context.fail;
    const options = outputOptions();
    const operands = args.filter(arg => arg !== "--json" && !arg.startsWith("--color=") && arg !== "--full");
    const hub = await connect();
    try {
      if (!operands.length) {
        const reply = await hub.request({ t: "questions" });
        if (reply.ok === false) return fail(String(reply.error ?? "questions are unavailable"));
        const rows = Array.isArray(reply.questions) ? reply.questions : [];
        if (options.json) return console.log(JSON.stringify(rows, null, 2));
        return printOutput(renderQuestions(rows, options.columns, undefined, asciiMarkers(process.env)), options.color);
      }
      const parsed = parseAnswerArgs(operands);
      if (!parsed.ok) return fail(parsed.error);
      const reply = await hub.request({ t: "answer", surface: "terminal", questionSet: parsed.value.set, answers: parsed.value.answers, ...(parsed.value.instruction === undefined ? {} : { instructed: parsed.value.instruction }) });
      if (reply.ok === false) return fail(String(reply.error ?? "the answer was refused"));
      if (options.json) return console.log(JSON.stringify({ ok: true, questionSet: reply.questionSet, state: reply.state, ...(reply.instructed ? { actor: reply.actor, instructed: true } : {}) }));
      printOutput(renderAnswerReceipt({ kind: "answer", set: reply.questionSet ?? parsed.value.set,
        actor: reply.instructed && typeof reply.actor === "string" ? reply.actor : undefined }), options.color);
    } finally { hub.close(); }
  }
