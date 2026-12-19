import { type Span } from "../console-state.ts";
import { renderReleaseChange, renderReleaseList, renderReleaseNew, renderReleaseShow } from "../task-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, outputOptions, showToolText, splitPresentation, taskOp } = context;
  const fail: CommandContext["fail"] = context.fail;
  const split = splitPresentation(args, { edges: true }), operands = split.operands;
  const [sub, name, revision, value] = operands;
  const present = outputOptions(split.flags); // before any request: an invalid --color must refuse before a mutation is sent
  const shown = (render: (data: any, columns?: number, now?: number, ascii?: boolean) => Span[][]) => async (text: Promise<string>) => showToolText(render, await text, present);
  if (sub === "list" && operands.length === 1) return shown(renderReleaseList)(taskOp("release_plan", {})); // `taskOp` sends the scoped read only to a hub that announces it, and the planner read to an older one
  if (sub === "show" && name && operands.length === 2) return shown(renderReleaseShow)(taskOp("release_show", { name }));
  if (sub === "new" && name && revision && operands.length === 4 && /^\d+$/.test(value ?? "")) return shown(renderReleaseNew)(taskOp("release_new", { name, goal: revision, order: Number(value) }));
  if (!name || !/^\d+$/.test(revision ?? "")) fail("usage: ahub release new <name> <goal> <order>|list|show <name>|plan <name> <revision> <dates-json>|activate|freeze|ship|drop <name> <revision>");
  const states: Record<string, string> = { activate: "active", freeze: "frozen", ship: "shipped", drop: "dropped" };
  let fields: unknown;
  if (sub === "plan" && value && operands.length === 4) {
    try { fields = JSON.parse(value); } catch { return fail("release dates must be JSON"); }
  } else if (sub && Object.hasOwn(states, sub) && operands.length === 3) fields = { state: states[sub] };
  else return fail("invalid release command");
  return shown(renderReleaseChange)(taskOp("release_change", { name, revision: Number(revision), fields }));
}
