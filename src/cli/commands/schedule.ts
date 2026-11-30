import { renderScheduleChange, renderScheduleList, renderScheduleRun } from "../schedule-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, outputOptions, showToolText, splitPresentation, taskOp } = context;
  const fail: CommandContext["fail"] = context.fail;
  // #335 (#512 AC3 and AC4): the person's schedule commands; #933: run, pause and resume are the configured conductor's too, admitted and audited by the daemon.
  // The hub keeps the schedules, their periods and the pause; this process only asks.
  const split = splitPresentation(args);
  const present = outputOptions(split.flags); // before any request: an invalid --color must refuse before a mutation is sent
  const [sub, id, ...extra] = split.operands;
  const usage = "usage: ahub schedule list | run <id> | pause <id> | resume <id> [--json] [--color=auto|always|never]";
  if (sub === "list" && id === undefined) return showToolText((data, _c, now, ascii) => renderScheduleList(data, present.columns, now, ascii), await taskOp("schedule_list", {}), present);
  if (!["run", "pause", "resume"].includes(sub ?? "") || !id || extra.length) return fail(usage);
  if (sub === "run") return showToolText((data, _c, now, ascii) => renderScheduleRun(data, present.columns, now, ascii), await taskOp("schedule_run", { id }, false, undefined, 90_000), present);
  return showToolText((data, _c, now, ascii) => renderScheduleChange(sub as "pause" | "resume", data, present.columns, now, ascii), await taskOp(sub === "pause" ? "schedule_pause" : "schedule_resume", { id }), present);
}
