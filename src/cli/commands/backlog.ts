import { parseBacklogReturn } from "../backlog-return-args.ts";
import { type Span } from "../console-state.ts";
import { renderBacklog } from "../output.ts";
import { renderBacklogResult, renderGroom } from "../task-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, outputArguments, outputOptions, printOutput, showToolText, splitPresentation, taskOp } = context;
    const fail: CommandContext["fail"] = context.fail;
    const split = splitPresentation(args, { edges: true }), operands = split.operands;
    const [sub, id, revision, value, ...reason] = operands;
    const present = outputOptions(split.flags); // before any request: an invalid --color must refuse before a mutation is sent
    const shown = (render: (data: any, columns?: number, now?: number, ascii?: boolean) => Span[][]) => async (text: Promise<string>) => showToolText(render, await text, present);
    if (sub === "list" && outputArguments().length === 1) {
      // #399: a table by default; --json prints the hub's listing unchanged, and a refusal is printed as it came.
      const options = outputOptions(), raw = await taskOp("hub_backlog_list", {});
      if (options.json) return console.log(raw);
      let cards: unknown;
      try { cards = JSON.parse(raw); } catch { return console.log(raw); }
      if (!Array.isArray(cards)) return console.log(raw);
      return printOutput(renderBacklog(cards, options.columns, Date.now(), options.full), options.color);
    }
    if (sub === "groom" && operands.length === 1) return shown(renderGroom)(taskOp("hub_planner_groom", {}));
    if (["return", "return-untouched"].includes(sub ?? "") && /^[1-9]\d*$/.test(id ?? "") && /^\d+$/.test(revision ?? "") && operands.length >= 4) {
      // #1177: `--reserved <peer>` / `--unreserve` edit the reservation atomically with the return (fields.reserved); with neither, the arguments are what they always were.
      const returned = parseBacklogReturn(operands.slice(3));
      if (!returned.ok) return fail(returned.error);
      return shown((data, columns, now, ascii) => renderBacklogResult("return-untouched", data, columns, now, ascii))(taskOp("hub_backlog_return_untouched", { id: Number(id), revision: Number(revision), reason: returned.value.reason, ...(returned.value.fields ? { fields: returned.value.fields } : {}) }));
    }
    if (sub === "add" && args.length >= 3) return console.log(await taskOp("hub_task_propose", { class: id, title: args.slice(2).join(" "), backlog: true }));
    if (!/^[1-9]\d*$/.test(id ?? "")) fail("usage: ahub backlog list|add <class> <title...>|pull|return <id>|plan|pin <id> <revision> <value> <reason...>|undo <id> <revision>");
    if (["pull", "return"].includes(sub ?? "") && operands.length === 2) return console.log(await taskOp(sub === "pull" ? "backlog_pull" : "backlog_return", { id }));
    if (!/^\d+$/.test(revision ?? "")) fail("planning revision is required");
    if (sub === "pull-ready" && operands.length >= 4) return shown((data, columns, now, ascii) => renderBacklogResult("pull-ready", data, columns, now, ascii))(taskOp("hub_backlog_pull", { id: Number(id), revision: Number(revision), reason: operands.slice(3).join(" ") }));
    if (sub === "split" && value && reason.length) {
      let parts: unknown;try { parts=JSON.parse(value); } catch { return fail("split parts must be JSON"); }
      return shown((data, columns, now, ascii) => renderBacklogResult("split", data, columns, now, ascii))(taskOp("hub_backlog_split", { id: Number(id), revision: Number(revision), parts, reason: reason.join(" ") }));
    }
    if (sub === "undo" && operands.length === 3) return shown((data, columns, now, ascii) => renderBacklogResult("undo", data, columns, now, ascii))(taskOp("hub_backlog_undo", { id: Number(id), revision: Number(revision) }));
    if (!["plan", "pin", "person"].includes(sub ?? "") || !value || !reason.length) fail("planning needs fields and a reason");
    let fields: unknown;
    try { fields = sub === "pin" ? { pinned: value === "true" ? true : value === "false" ? false : undefined } : sub === "person" ? { needsPerson: value === "true" ? true : value === "false" ? false : undefined } : JSON.parse(value); }
    catch { return fail("planning fields must be JSON"); }
    if ((sub === "pin" || sub === "person") && value !== "true" && value !== "false") fail(`${sub} must be true or false`);
    return shown((data, columns, now, ascii) => renderBacklogResult(sub === "person" ? "plan" : sub as "plan" | "pin", data, columns, now, ascii))(taskOp("hub_backlog_plan", { id: Number(id), revision: Number(revision), fields, reason: reason.join(" ") }));
  }
