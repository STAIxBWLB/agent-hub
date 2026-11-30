import { asciiMarkers } from "../console-state.ts";
import { renderAskAnswer } from "../answer-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect, outputOptions, printOutput } = context;
  const fail: CommandContext["fail"] = context.fail;
  const remember = args.includes("--remember");
  const question = args.filter((a) => a !== "--remember").join(" ");
  if (!question.trim()) fail("usage: ahub ask [--remember] <question...>");
  const hub = await connect();
  const res = await hub.request({ t: "ask", question, remember }, 75_000); // above the hub's own budget (probe + 45 s model call)
  hub.close();
  if (!res.ok) fail(res.error);
  const options = outputOptions([]);
  printOutput(renderAskAnswer(res, options.columns, undefined, asciiMarkers(process.env)), options.color);
}
