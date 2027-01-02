import { CONVERSATION_ROUTE } from "../../hub/envelope.ts";
import { reviewDecisionRefusal } from "../../hub/review-stop.ts";
import { INSTRUCTION_CONTROL_TIMEOUT_MS } from "../../hub/instructed-exact.ts";
import { parseSynthesisManifest, synthesisManifestHash } from "../../hub/synthesis-readiness.ts";
import { renderHandoffReceipt, renderHandoffs } from "../handoff-output.ts";
import { parseHandoffArgs, splitHandoffPresentation } from "../handoff-args.ts";
import { resolveProfile } from "../../hub/profiles.ts";
import { join } from "node:path";
import { CLASSES } from "../../hub/board.ts";
import { unknownOption, unknownOptionRefusal, withoutSeparator } from "../free-text.ts";
import { readEvents } from "../../hub/events.ts";
import { appendRecords, LABELS, labelTarget, RESEARCH_SCHEMA, projectKey, readStores, type Label, type TaskRecord } from "../../hub/research.ts";
import { refuseSynthesisTaskMismatch } from "../commands/shared-refusals.ts";
import { type Span } from "../console-state.ts";
import { subcommandUsage } from "../help.ts";
import { renderReviewDecision, renderTaskCancel, renderTaskShow } from "../task-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect, contract, identity, missingTaskText, outputOptions, projectConfig, researchProject, showToolText, splitPresentation, stateDir, takeFlags, taskOp, warn } = context;
    const fail: CommandContext["fail"] = context.fail;
    const presentation = splitPresentation(args, { valueFlags: ["--reason", "--superseded-by", "--revision"], edges: true });
    const shownTask = (render: (data: any, columns?: number, now?: number, ascii?: boolean) => Span[][]) => async (text: Promise<string>) => showToolText(render, await text, outputOptions(presentation.flags));
    // task show and task cancel read their presentation options before the request goes out (a refusal after a cancel would invite a retry of work already done)
    if (["show", "cancel", "review-decide"].includes(args[0] ?? "")) outputOptions(presentation.flags);
    const [sub, ...rest] = ["show", "cancel", "review-decide"].includes(args[0] ?? "") ? presentation.operands : args;
    if (sub === "review-decide") {
      const invalid = (): never => fail("Use ahub task review-decide <id> from the attested Claude conductor shell with one JSON object on stdin (choice, reason, quote, finding for accepted).");
      if (identity.role !== "tools" || process.env.CLAUDECODE !== "1" || !process.env.CLAUDE_CODE_SESSION_ID)
        return fail(`Check ahub status for the configured conductor. ${reviewDecisionRefusal().message}`);
      if (rest.length !== 1 || !/^[1-9]\d*$/.test(rest[0]!) || process.stdin.isTTY) return invalid();
      const hub = await connect();
      try {
        if (await taskOp("hub_review_decide", { preflight: true }, false, hub) !== "attested") return invalid();
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of process.stdin) {
          const part = Buffer.from(chunk);
          bytes += part.length;
          if (bytes > 16 * 1024) return invalid();
          chunks.push(part);
        }
        let fields: unknown;
        try { fields = JSON.parse(Buffer.concat(chunks).toString()); } catch { return invalid(); }
        if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.hasOwn(fields, "id")) return invalid();
        return await shownTask(renderReviewDecision)(taskOp("hub_review_decide", { ...fields, id: Number(rest[0]) }, false, hub));
      } finally { hub.close(); }
    }
    if (sub === "receipt-propose" || sub === "receipt-show") {
      const { runReceipt } = await import("../receipt-command.ts");
      if (rest.length) return fail(`usage: ahub task ${sub} with one JSON object on stdin`);
      return runReceipt(sub, identity.role, stateDir, connect, fail);
    }
    if (sub === "role") {
      if (rest.length !== 2 || !/^[1-9]\d*$/.test(rest[0]!)) fail("usage: ahub task role <id> <role|none>");
      const hub = await connect();
      try { const reply = await hub.request({ t: "task_catalog_role", id: Number(rest[0]), role: rest[1] === "none" ? null : rest[1] }); if (!reply.ok) fail(reply.error); console.log(reply.text); }
      finally { hub.close(); }
      return;
    }
    if (sub === "cancel") {
      const { one, rest: positional } = takeFlags(rest, ["--reason", "--superseded-by", "--revision"], []);
      const revision = one["--revision"] === undefined ? undefined : Number(one["--revision"]);
      if (positional.length !== 1 || !/^[1-9]\d*$/.test(positional[0]!) || !one["--reason"]?.trim() || (revision !== undefined && (!/^\d+$/.test(one["--revision"]!) || !Number.isSafeInteger(revision)))) fail("usage: ahub task cancel <id> --reason <text> [--superseded-by <ref>] [--revision N]");
      return shownTask(renderTaskCancel)(taskOp("hub_task_cancel", { id: Number(positional[0]), reason: one["--reason"], ...(one["--superseded-by"] === undefined ? {} : { superseded_by: one["--superseded-by"] }), ...(revision === undefined ? {} : { revision }) }));
    }
    if (sub === "show") {
      // a stray operand (for example the value of a `--color always` that is not the `--color=` form) is a usage error, never silently ignored
      if (rest.length !== 1) fail("usage: ahub task show <id> [--json] [--full] [--color=auto|always|never]");
      // CLI output standard v1: a lookup that finds nothing is a failure (stderr, exit 1), not a successful print. The daemon answers a missing id with a JSON string
      // (`"no task #N"`) while a found task is an object. The exit code is the standard's and is set apart from the format: `--json` keeps printing the hub's own document
      // byte for byte on stdout, and exits 1 like the human path, which prints the error and a next step on stderr instead.
      const shown = taskOp("task_show", { id: rest[0] });
      const missing = missingTaskText(await shown);
      if (missing !== undefined && !outputOptions(presentation.flags).json) return fail(missing, false, undefined, "ahub board");
      await shownTask(renderTaskShow)(shown);
      if (missing !== undefined) process.exitCode = 1; // --json printed the hub's document above; a lookup that found nothing still fails
      return;
    }
    if (sub === "claim") {
      // #901: a person's verdict on one declared plan claim. The claim is named by its 1-based slot and its text is never typed, stored or printed here.
      const { one, rest: positional } = takeFlags(rest, ["--model", "--model-said", "--manifest", "--disposition"], []);
      if (positional.length !== 3 || !/^[1-9]\d*$/.test(positional[0]!) || !/^[1-9]\d*$/.test(positional[1]!) || !["supported", "unsupported", "unclear"].includes(positional[2]!)
        || (one["--manifest"] === undefined) !== (one["--disposition"] === undefined)
        || one["--manifest"] !== undefined && !["resolved", "qualified"].includes(one["--disposition"]!)) fail("usage: ahub task claim <id> <slot> <supported|unsupported|unclear> [--model <label>] [--model-said <supported|unsupported|unclear>] [--manifest <manifest.json> --disposition <resolved|qualified>]");
      const manifest = one["--manifest"] === undefined ? undefined : parseSynthesisManifest(contract(one["--manifest"], "manifest"));
      if (manifest && manifest.taskId !== Number(positional[0])) return refuseSynthesisTaskMismatch(fail);
      const reply = JSON.parse(await taskOp("claim_verdict", { id: Number(positional[0]), slot: Number(positional[1]), verdict: positional[2], ...(one["--model"] === undefined ? {} : { model: one["--model"] }), ...(one["--model-said"] === undefined ? {} : { modelVerdict: one["--model-said"] }), ...(manifest === undefined ? {} : { manifest, synthesis: { manifestSha256: synthesisManifestHash(manifest), disposition: one["--disposition"] } }) })) as { task: number; recorded?: { slot: number; verdict: string; model?: string; modelVerdict?: string; synthesis?: { manifestSha256: string; disposition: string } } };
      return console.log(`task #${reply.task}: claim ${reply.recorded?.slot} recorded as ${reply.recorded?.verdict}${reply.recorded?.model ? ` (model ${reply.recorded.model}` : ""}${reply.recorded?.modelVerdict ? `${reply.recorded?.model ? ", " : " ("}model said ${reply.recorded.modelVerdict}` : ""}${reply.recorded?.model || reply.recorded?.modelVerdict ? ")" : ""}${reply.recorded?.synthesis ? `; synthesis ${reply.recorded.synthesis.disposition} @ ${reply.recorded.synthesis.manifestSha256}` : ""}`);
    }
    if (sub === "escalate") return console.log(await taskOp("task_escalate", { id: rest[0] }));
    if (sub === "assign") {
      const { one, rest: positional } = takeFlags(rest, ["--role", "--revision"], []);
      const role = one["--role"] ?? "owner", rawRevision = one["--revision"], revision = rawRevision === undefined ? undefined : Number(rawRevision);
      if (positional.length !== 2 || !["owner", "reviewer", "planner"].includes(role) || (rawRevision !== undefined && (!/^\d+$/.test(rawRevision) || !Number.isSafeInteger(revision)))) fail("usage: ahub task assign <id> <peer> [--role owner|reviewer|planner] [--revision N]");
      return console.log(await taskOp(revision === undefined ? "task_assign" : "task_assign_checked", { id: positional[0], peer: positional[1], ...(role !== "owner" ? { role } : {}), ...(revision === undefined ? {} : { revision }) }));
    }
    if (sub === "unassign") {
      const { one, rest: positional } = takeFlags(rest, ["--role", "--revision"], []);
      const role = one["--role"] ?? "owner", rawRevision = one["--revision"], revision = rawRevision === undefined ? undefined : Number(rawRevision);
      if (positional.length !== 1 || !["owner", "reviewer"].includes(role) || (rawRevision !== undefined && (!/^\d+$/.test(rawRevision) || !Number.isSafeInteger(revision)))) fail("usage: ahub task unassign <id> [--role owner|reviewer] [--revision N]");
      return console.log(await taskOp("task_unassign", { id: positional[0], role, ...(revision === undefined ? {} : { revision }) }));
    }
    if (sub === "label") {
      // #247: a later verdict on an approved task, for research records (#933: an agent's own task only, attributed to it).
      const { one, rest: positional } = takeFlags(rest, ["--created"], []);
      const id = Number(positional[0]), label = positional[1] as Label;
      if (positional.length !== 2 || !/^[1-9]\d*$/.test(positional[0]!) || !Number.isSafeInteger(id) || !(LABELS as readonly string[]).includes(label)) fail(`usage: ahub task label <id> ${LABELS.join("|")} [--created <time from ahub research export>]`);
      // #933: the daemon checks the current board row only, so an agent never names an earlier task with this id from before a reset.
      if (identity.role === "tools" && one["--created"] !== undefined) fail("--created names an earlier task with this id; only the person labels it (ahub console or a terminal)");
      const project = researchProject();
      // #933: an agent labels only its own task, which the daemon checks by role; its record names it, so it never reads as the person's verdict.
      if (identity.role === "tools") await taskOp("task_label_check", { id });
      let record: TaskRecord;
      try { record = labelTarget(readStores(project.id), readEvents(join(stateDir, "events.jsonl")), id, one["--created"]); } catch (error) { fail((error as Error).message); }
      appendRecords(project.id, [{ schema: RESEARCH_SCHEMA, kind: "label", project: projectKey(project.id), task: id, createdAt: record!.createdAt!, label, at: new Date().toISOString(), ...(identity.role === "tools" ? { by: identity.peer } : {}) }]);
      return console.log(`task #${id} (approved ${record!.approvedAt}) labelled ${label} in the research records`);
    }
    if (sub === "handoff") {
      const { flags, operands } = splitHandoffPresentation(rest);
      const present = outputOptions(flags);
      const parsed = parseHandoffArgs(operands);
      if ("usage" in parsed) return fail(parsed.usage);
      let text: string;
      if ("view" in parsed && parsed.view === "list") text = await taskOp("hub_task_handoffs", {});
      else if (context.caller.role === "tools") {
        // Never fall through to the planner tool, even for a conductor who is also a planner.
        const session = process.env.CLAUDE_CODE_SESSION_ID;
        if (context.liveTest) return fail("A live test cannot hand off work. Ask the configured conductor in the selected project. Use ahub task handoff --list to read existing handoffs.");
        // A peer label alone is not a Claude Code shell. A standby shell has the native marker even without a managed launch.
        if (context.projectCatalog.definitionOf(context.caller.peer)?.transport === "claude-channel" && !process.env.CLAUDECODE)
          return fail(`${CONVERSATION_ROUTE} Use an interactive Claude Code shell for a direct instruction or a managed Claude session for the exact form. Check ahub task handoff --list first.`);
        const hub = await connect();
        try {
          // Choose once before dispatch. An older daemon can still verify the exact form.
          const t = hub.features.includes("handoff_step") ? "handoff_step" : "instruction_execute";
          if (t === "instruction_execute" && !session)
            return fail(`${CONVERSATION_ROUTE} This hub requires an exact instruction in a managed Claude session. Check ahub task handoff --list.`);
          const result = await hub.request({ t, session, handoff: operands }, INSTRUCTION_CONTROL_TIMEOUT_MS);
          if (result.ok !== true || typeof result.output !== "string") return fail(`Handoff not confirmed. ${String(result.error ?? "No receipt returned.")} Check ahub task handoff --list before retrying.`);
          text = result.output;
        } finally { hub.close(); }
      } else text = "view" in parsed ? await taskOp("hub_task_handoff_sync", {}) : await taskOp("hub_task_handoff", { ...parsed });
      if ("view" in parsed) return showToolText((data, _c, now, ascii) => renderHandoffs(data, present.columns, now, ascii), text, present);
      return showToolText((data, _c, now, ascii) => renderHandoffReceipt(data, present.columns, now, ascii), text, present);
    }
    if (sub !== "propose" || rest.length < 1) fail("usage: ahub task propose [<class>] <title...> | show <id> | assign <id> <peer> | unassign <id> | cancel <id> --reason <text> | escalate <id> | handoff --project <root|id> <title...>");
    // `--class` is the explicit form. A first word that is a class name is still taken as the class (the documented
    // short form), but said out loud: "review the auth module" would otherwise be filed as class review, silently.
    const urgent = rest.includes("--urgent"), backlog = rest.includes("--backlog"), needsNetwork = rest.includes("--needs-network"), needsWorktree = rest.includes("--needs-worktree");
    const flags = takeFlags(rest.filter((a) => a !== "--urgent" && a !== "--backlog" && a !== "--needs-network" && a !== "--needs-worktree"), ["--owner", "--detail", "--class"], ["--path", "--after"]);
    const positional = !flags.one["--class"] && ((CLASSES as readonly string[]).includes(flags.rest[0] ?? "") || Object.hasOwn((() => { const config = projectConfig(); return resolveProfile(config.profile, config.profile_overrides); })().classes, flags.rest[0] ?? "")) && flags.rest.length > 1;
    // #1433: a title word that is an option the command does not know, or -h, is refused before anything is filed. A lone `--` ends the options, so a title that starts with dashes can still be typed.
    const stray = unknownOption(flags.rest);
    if (stray) fail(unknownOptionRefusal(stray, "ahub task propose", subcommandUsage("task", "propose")));
    const textWords = withoutSeparator(flags.rest);
    const cls = flags.one["--class"] ?? (positional ? textWords[0] : undefined);
    const title = (positional ? textWords.slice(1) : textWords).join(" ");
    if (positional) warn(`"${cls}" was taken as the class and left out of the title`, "use --class <c> when the title itself starts with that word");
    console.log(await taskOp("hub_task_propose", { ...(cls ? { class: cls } : {}), title, owner: flags.one["--owner"], detail: flags.one["--detail"], ...(flags.many["--path"]?.length ? { refs: { paths: flags.many["--path"] } } : {}), ...(flags.many["--after"]?.length ? { after: flags.many["--after"].map(Number) } : {}), ...(urgent ? { urgent: true } : {}), ...(needsNetwork ? { needs_network: true } : {}), ...(needsWorktree ? { needs_worktree: true } : {}), ...(backlog ? { backlog: true } : {}) }));
  }
