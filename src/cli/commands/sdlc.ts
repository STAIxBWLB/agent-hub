import { roadmapWorktree, writeRoadmap as writeRoadmap_ } from "../roadmap-write.ts";
import { loadConfig } from "../../hub/config.ts";
import { sdlcCheckExitCode } from "../../hub/sdlc-check.ts";
import { hubGitSync, hubGitEnv } from "../../hub/git.ts";
import { parseReleaseGuardArgv, parseReleasePushUpdates } from "../sdlc-release-guard.ts";
import { validReleaseVersion } from "../../hub/sdlc-release-authorization.ts";
import { ControlClient } from "../../hub/control-client.ts";
import { asciiMarkers } from "../console-state.ts";
import { renderTaskShow } from "../task-output.ts";
import { SURVEY_FOCUS } from "../../hub/advisor-survey.ts";
import { renderAuthorization, renderSdlcCosts, renderSdlcExplain, renderSdlcMerge, renderSdlcMetrics, renderSdlcQueue, renderSdlcRelease, renderSdlcStatus, renderSdlcAudit, renderSdlcCheck, renderSdlcConfiguration, renderSdlcSync, renderSdlcSurvey, renderSdlcReceipt, renderSdlcReadback, renderSdlcTrain } from "../sdlc-output.ts";
import type { CommandContext, SdlcReceiptOutput } from "../command-context.ts";

export async function run(context: CommandContext, receiptOutput?: SdlcReceiptOutput) {
    const { SDLC_READ, connect, cwd, outputArguments, outputOptions, printOutput, sdlcOperands, showToolText, splitPresentation, takeFlags } = context;
    const fail: CommandContext["fail"] = context.fail;
    // #2248: record, release-assign, train and plan-review are the person's steps, which the configured conductor may also run on the person's instruction. Their tools go to the daemon as one step message, never as the bare tool call; every other tool is the plain task op.
    const stepOp = async (tool: string, args: Record<string, unknown>): Promise<string> => {
      const hub = await connect();
      try { const reply = await hub.request({ t: "sdlc", op: "step", tool, args }, 30_000); if (!reply.ok) fail(`${reply.error}; run ahub sdlc status <task> to see where it stands`); return String(reply.text); }
      finally { hub.close(); }
    };
    const STEP_TOOLS = new Set(["hub_sdlc_record", "hub_release_assign", "hub_release_configure", "hub_release_cut", "hub_plan_review"]);
    const taskOp = (tool: string, args: Record<string, unknown>, ...rest: [boolean?, ControlClient?, number?]): Promise<string> => STEP_TOOLS.has(tool) ? stepOp(tool, args) : context.taskOp(tool, args, ...rest);
    const args = sdlcOperands(), present = SDLC_READ.includes(args[0] ?? "") ? outputOptions() : undefined;
    /** The human form (#814). Each site keeps its own `if (present.json) console.log(JSON.stringify(...))`, so the JSON branch stays visible to the guard test. */
    const human = (render: Parameters<typeof showToolText>[0], data: unknown, display = present ?? outputOptions([])) =>
      printOutput(render(data, display.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), display.color);
    const receipt = (title: string, ...lines: string[]) => human(renderSdlcReceipt, { title, lines });
    const toolReport = async (render: Parameters<typeof showToolText>[0], result: Promise<string>) => showToolText(render, await result, outputOptions([]));
    const sub = args[0], id = args[1] === undefined ? undefined : Number(args[1]);
    if (sub === "configure") {
      const parsed = takeFlags(args.slice(1), ["--mode", "--required-checks"], []);
      if (parsed.rest.length || !Object.keys(parsed.one).length || ["--mode", "--required-checks"].some(flag => args.filter(arg => arg === flag).length > 1)
        || parsed.one["--mode"] !== undefined && !["off", "advise"].includes(parsed.one["--mode"]))
        fail("usage: ahub sdlc configure [--mode off|advise] [--required-checks check,lint]");
      const hub = await connect();
      try {
        const result = await hub.request({ t: "sdlc", op: "configure", instructionClaim: true,
          ...(parsed.one["--mode"] === undefined ? {} : { mode: parsed.one["--mode"] }),
          ...(parsed.one["--required-checks"] === undefined ? {} : { required_checks: parsed.one["--required-checks"] === "" ? [] : parsed.one["--required-checks"].split(",").map(name => name.trim()) }) });
        if (!result.ok) fail(/unknown SDLC operation|does not know/.test(String(result.error)) ? "running hub does not support instructed SDLC configuration; upgrade and restart it first" : result.error);
        const { rid: _transportId, ...receipt } = result;
        if (present!.json) console.log(JSON.stringify(receipt, null, 2)); else human(renderSdlcConfiguration, receipt);
      } finally { hub.close(); }
      return;
    }
    if (sub === "check") {
      // #1856 T2: a read-only audit; exit 1 only on a fail row (CLI output standard v1), warnings and unknowns change nothing.
      if (args.length !== 1) fail("usage: ahub sdlc check [--json]");
      const hub = await connect();
      try {
        const reply = await hub.request({ t: "sdlc", op: "check" }, 45_000);
        if (!reply.ok && /unknown SDLC operation/.test(String(reply.error))) fail("running hub does not support ahub sdlc check; upgrade and restart it first");
        if (!reply.ok) fail(`ahub sdlc check refused: ${String(reply.error)}; run ahub doctor to see whether the hub is healthy`);
        const { rid: _transportId, ok: _ok, ...report } = reply;
        if (present!.json) console.log(JSON.stringify(report, null, 2)); else human(renderSdlcCheck, report);
        if (sdlcCheckExitCode(report)) process.exitCode = 1;
      } finally { hub.close(); }
      return;
    }
    if (sub === "sync") {
      // #1856 T3: the preview writes nothing; `--apply --confirm <fingerprint>` re-plans first and refuses on any drift.
      // #1856 T4: the two opt-in actions are named again on apply, so the re-plan covers exactly what the preview showed.
      const rest = args.slice(1), writeRoadmap = rest.includes("--write-roadmap"), closeSettled = rest.includes("--close-settled-issues");
      const tail = rest.filter(arg => arg !== "--write-roadmap" && arg !== "--close-settled-issues"), apply = tail[0] === "--apply";
      if (apply ? tail.length !== 3 || tail[1] !== "--confirm" || !/^[a-f0-9]{64}$/.test(tail[2]!) : tail.length) fail("usage: ahub sdlc sync [--write-roadmap] [--close-settled-issues] [--json] | ahub sdlc sync [--write-roadmap] [--close-settled-issues] --apply --confirm <fingerprint> [--json]");
      let root: string | undefined, tracked = false;
      if (writeRoadmap) {
        try {
          root = roadmapWorktree(cwd, context.invokedFrom);
          tracked = ["docs/roadmap.json", "docs/roadmap.md"].some(file => hubGitSync(["-C", root!, "ls-files", "--error-unmatch", file], { encoding: "utf8", timeout: 5000 }).status === 0);
        } catch { fail("--write-roadmap needs a Git worktree of this project; cd into the project checkout and run ahub sdlc sync --write-roadmap again"); }
      }
      const hub = await connect();
      try {
        const reply = await hub.request({ t: "sdlc", op: "sync", ...(writeRoadmap ? { writeRoadmap: true, roadmapTracked: tracked } : {}), ...(closeSettled ? { closeSettled: true } : {}), ...(apply ? { apply: true, confirm: tail[2] } : {}) }, 90_000);
        if (!reply.ok && /unknown SDLC operation/.test(String(reply.error))) fail("running hub does not support ahub sdlc sync; upgrade and restart it first");
        if (!reply.ok) fail(`ahub sdlc sync refused: ${String(reply.error)}`);
        if (apply && reply.roadmapFiles && root) {
          try { const policy = loadConfig(cwd); writeRoadmap_(root, reply.roadmapFiles, { deny: policy.local.deny, readOnly: policy.data?.readonly ?? [], pii: policy.pii?.paths ?? [] }); reply.results.push({ task: 0, kind: "roadmap refresh", ok: true }); }
          catch (error) { reply.results.push({ task: 0, kind: "roadmap refresh", ok: false, error: error instanceof Error ? error.message : "roadmap files were not written" }); }
          delete reply.roadmapFiles;
        }
        const { rid: _transportId, ok: _ok, ...report } = reply;
        if (present!.json) console.log(JSON.stringify(report, null, 2)); else human(renderSdlcSync, report);
        if (apply && Array.isArray(report.results) && report.results.some((row: { ok: boolean }) => !row.ok)) process.exitCode = 1;
      } finally { hub.close(); }
      return;
    }
    if (sub === "authorize-release") {
      if (args.length !== 2 || !validReleaseVersion(args[1])) fail("usage: ahub sdlc authorize-release <version>");
      const result = hubGitSync(["rev-parse", "--verify", "HEAD"], { cwd, env: hubGitEnv(process.env, { repositoryIsolation: true }), encoding: "utf8", timeout: 2000 });
      const commit = result.stdout?.trim();
      if (result.status !== 0 || !commit || !/^[a-f0-9]{40}$/.test(commit)) fail("candidate commit unavailable");
      const hub = await connect();
      try { const reply = await hub.request({ t: "sdlc", op: sub, version: args[1], commit }, 30_000); if (!reply.ok) fail(reply.error); if (present!.json) console.log(JSON.stringify(reply.authorization, null, 2)); else human(renderAuthorization, reply.authorization); }
      finally { hub.close(); }
      return;
    }
    if (sub === "release-guard" || sub === "release-guard-hook") {
      let original: Buffer | undefined;
      let request: Record<string, unknown>;
      if (sub === "release-guard-hook") {
        if (args.length !== 3) fail("release hook needs its remote name and URL");
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of process.stdin) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 128 * 1024) fail("release push inventory exceeds the guard bound"); chunks.push(bytes); }
        original = Buffer.concat(chunks);
        let input: string;
        try { input = new TextDecoder("utf-8", { fatal: true }).decode(original); } catch { fail("release push inventory is not UTF-8"); }
        const parsed = parseReleasePushUpdates(args[1]!, args[2]!, input);
        if (!parsed.ok) fail(parsed.reason);
        // Ordinary branch pushes keep working with the daemon offline.
        if (!parsed.updates.length) { process.stdout.write(original); return; }
        request = { t: "sdlc", op: sub, remoteName: parsed.remoteName, remoteUrl: parsed.remoteUrl, stdin: input };
      } else {
        if (args[1] !== "--") fail("usage: ahub sdlc release-guard -- git push origin v<version> | gh release create v<version> | npm publish");
        const argv = args.slice(2), parsed = parseReleaseGuardArgv(argv);
        if (!parsed.ok) fail(parsed.reason);
        // Literal preflights cannot attest a command redirected by ambient target selectors.
        const selectors = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", ...(parsed.request.kind === "gh-release" ? ["GH_REPO", "GH_HOST"] : []), ...(parsed.request.kind === "npm-publish" ? Object.keys(process.env).filter(key => /^npm_config_(?:prefix|workspace|workspaces|userconfig|globalconfig|registry)$/i.test(key)) : [])];
        if (selectors.some(key => process.env[key] !== undefined)) fail("release guard refuses ambient target selectors");
        request = { t: "sdlc", op: sub, argv };
      }
      let hub: ControlClient | undefined;
      try {
        hub = await connect();
        const reply = await hub.request(request, 30_000);
        if (!reply.ok) fail(reply.error ?? "release authorization refused");
        if (original) process.stdout.write(original); else receipt("Release guard", "release authorization matched");
      } catch { fail("release authorization unavailable; the daemon must be reachable with a matching person approval"); }
      finally { hub?.close(); }
      return;
    }
    if (sub === "survey") {
      const action = args[1];
      if (action === "start") {
        const flags = takeFlags(args.slice(2), ["--focus"], []);
        if (flags.rest.length || args.filter(arg => arg === "--focus").length > 1 || flags.one["--focus"] !== undefined && !(SURVEY_FOCUS as readonly string[]).includes(flags.one["--focus"])) fail("usage: ahub sdlc survey start [--focus bugs|tests|debt|deps|dx|docs]");
        const hub = await connect();
        try {
          const reply = await hub.request({ t: "sdlc", op: "survey-start", ...(flags.one["--focus"] === undefined ? {} : { focus: flags.one["--focus"] }) }, 60_000);
          if (!reply.ok) fail(/unknown SDLC operation|does not know/.test(String(reply.error)) ? "running hub does not support advisor surveys; upgrade and restart it first" : reply.error);
          const receipt = { task: reply.task, survey: reply.survey, ref: reply.ref, ...(reply.focus === undefined ? {} : { focus: reply.focus }) };
          if (present!.json) console.log(JSON.stringify(receipt, null, 2)); else human(renderSdlcSurvey, receipt);
        } finally { hub.close(); }
        return;
      }
      if (action === "show" && args.length === 3 && /^[1-9]\d*$/.test(args[2]!) && Number.isSafeInteger(Number(args[2]))) {
        const hub = await connect();
        try {
          const reply = await hub.request({ t: "sdlc", op: "survey-show", id: Number(args[2]) });
          if (!reply.ok) fail(reply.error);
          if (present!.json) console.log(JSON.stringify(reply.survey ?? null, null, 2)); else human(renderSdlcSurvey, reply.survey);
        } finally { hub.close(); }
        return;
      }
      fail("usage: ahub sdlc survey start [--focus bugs|tests|debt|deps|dx|docs] | ahub sdlc survey show <task>");
    }
    if (sub === "audit") {
      // #1403 A4: `audit start [--profile quick|standard] [--since <ref>] [--auditor <peer>]` files the read-only audit task and seeds its ledger; `audit show [<audit>]` reads the newest or the named one.
      const action = args[1];
      if (action === "start") {
        const flags = takeFlags(args.slice(2), ["--profile", "--since", "--auditor"], []);
        if (flags.rest.length || (flags.one["--profile"] !== undefined && !["quick", "standard"].includes(flags.one["--profile"]))) fail("usage: ahub sdlc audit start [--profile quick|standard] [--since <ref>] [--auditor <peer>]");
        const hub = await connect();
        try {
          if (flags.one["--auditor"] !== undefined && !hub.features.includes("security_audit_named_auditor")) fail("the running hub does not support named audit owners; upgrade agent-hub and run ahub restart before retrying");
          const reply = await hub.request({ t: "sdlc", op: "audit-start", ...(flags.one["--profile"] !== undefined ? { profile: flags.one["--profile"] } : {}), ...(flags.one["--since"] !== undefined ? { since: flags.one["--since"] } : {}), ...(flags.one["--auditor"] !== undefined ? { auditor: flags.one["--auditor"] } : {}) }, 60_000);
          if (!reply.ok) fail(/unknown SDLC operation|does not know/.test(String(reply.error)) ? `${reply.error}; the running hub does not support security audits; upgrade agent-hub and run ahub restart before retrying` : reply.error);
          if (present!.json) console.log(JSON.stringify({ task: reply.task, audit: reply.audit, units: reply.units, planned: reply.planned, carried: reply.carried, partial: reply.partial, ref: reply.ref }, null, 2));
          else receipt("Audit start", `task #${reply.task}: security audit ${reply.audit} started at ${String(reply.ref).slice(0, 12)}, ${reply.units} units (${reply.planned} planned, ${reply.carried} carried over)${reply.partial ? ", partial" : ""}`);
        } finally { hub.close(); }
        return;
      }
      if (action === "show") {
        const given = args[2] === undefined ? undefined : Number(args[2]);
        if (args.length > 3 || given !== undefined && (!Number.isSafeInteger(given) || given <= 0)) fail("usage: ahub sdlc audit show [<audit>]");
        const hub = await connect();
        try {
          const reply = await hub.request({ t: "sdlc", op: "audit-show", ...(given !== undefined ? { id: given } : {}) }, 30_000);
          if (!reply.ok) fail(reply.error);
          if (present!.json) console.log(JSON.stringify(reply.audit ?? null, null, 2)); else human(renderSdlcAudit, reply);
        } finally { hub.close(); }
        return;
      }
      fail("usage: ahub sdlc audit start [--profile quick|standard] [--since <ref>] [--auditor <peer>] | ahub sdlc audit show [<audit>]");
    }
    if (sub === "queue" || sub === "release") {
      const repo = args[1], liveIssues = args.slice(2).map(Number);
      if (!repo || args.length > 34 || (sub === "queue" && args.length !== 2) || liveIssues.some(id => !Number.isSafeInteger(id) || id <= 0)) fail("usage: ahub sdlc queue <owner/repository> | release <owner/repository> [live-issue...]");
      const hub = await connect();
      try { const reply = await hub.request({ t: "sdlc", op: sub, repo, liveIssues }, 30_000); if (!reply.ok) fail(reply.error); if (present!.json) console.log(JSON.stringify(reply, null, 2)); else human(sub === "queue" ? renderSdlcQueue : renderSdlcRelease, reply); }
      finally { hub.close(); }
      return;
    }
    if (sub === "train") {
      const operation = args[1], releaseId = Number(args[2]), revision = Number(args[3]);
      if (!Number.isSafeInteger(releaseId) || releaseId <= 0) fail("usage: ahub sdlc train report|configure|cut <release-id> [revision] [configuration-json]");
      if (operation === "report" && args.length === 3) return toolReport(renderSdlcTrain, taskOp("hub_release_report", { id: releaseId }));
      if (!Number.isSafeInteger(revision) || revision < 0) fail("train mutation requires its current revision");
      if (operation === "cut" && args.length === 4) return toolReport(renderSdlcTrain, taskOp("hub_release_cut", { id: releaseId, revision }));
      if (operation === "configure" && args.length === 5) {
        let fields;
        try { fields = JSON.parse(args[4]!); } catch { return fail("release train configuration must be JSON"); }
        if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.keys(fields).some(key => !["state", "cut", "hotfix"].includes(key))) fail("invalid release train configuration fields");
        return toolReport(renderSdlcTrain, taskOp("hub_release_configure", { ...fields, id: releaseId, revision }));
      }
      fail("usage: ahub sdlc train report|configure|cut <release-id> [revision] [configuration-json]");
    }
    if (sub === "release-assign") {
      const revision = Number(args[2]), release = args[3] === "none" ? null : Number(args[3]);
      if (!Number.isSafeInteger(id) || id! <= 0 || !Number.isSafeInteger(revision) || revision < 0 || release !== null && (!Number.isSafeInteger(release) || release <= 0) || args.length < 5) fail("usage: ahub sdlc release-assign <task> <planning-revision> <release-id|none> <reason...>");
      return toolReport(renderTaskShow, taskOp("hub_release_assign", { id, revision, release, reason: args.slice(4).join(" ") }));
    }
    if (sub === "costs") {
      if (args.length > 2) fail("usage: ahub sdlc costs [owner/repository]");
      const text = await taskOp("hub_sdlc_costs", { ...(args[1] ? { repo: args[1] } : {}) });
      return showToolText((data, columns, now) => renderSdlcCosts(data, columns, now, asciiMarkers(process.env, process.argv.includes("--ascii"))), text, present!);
    }
    if (sub === "metrics") {
      const flags = takeFlags(args.slice(1), ["--since"], []);
      if (flags.rest.length) fail("usage: ahub sdlc metrics [--since <YYYY-MM-DD|ISO time>]");
      const text = await taskOp("hub_sdlc_metrics", { ...(flags.one["--since"] !== undefined ? { since: flags.one["--since"] } : {}) });
      return showToolText((data, columns, now) => renderSdlcMetrics(data, columns, now, asciiMarkers(process.env, process.argv.includes("--ascii"))), text, present!);
    }
    if (sub === "plan-review") {
      const revision = Number(args[2]);
      if (!Number.isSafeInteger(id) || id! <= 0 || !Number.isSafeInteger(revision) || revision < 0 || args.length < 4) fail("usage: ahub sdlc plan-review <task> <revision> <reason...>");
      const flags = takeFlags(args.slice(3), ["--review", "--reviewers", "--ci"], []);
      const scope = flags.one["--review"], reviewers = flags.one["--reviewers"];
      if (!flags.rest.length || (scope === undefined) !== (reviewers === undefined)) fail("plan-review needs a reason and both --review and --reviewers when supplying review scope");
      return toolReport(renderTaskShow, taskOp("hub_plan_review", { id, revision, reason: flags.rest.join(" "), ...(scope !== undefined ? { review: { scope, reviewers: Number(reviewers) } } : {}), ...(flags.one["--ci"] !== undefined ? { ci: flags.one["--ci"] } : {}) }));
    }
    if (sub === "accept-departure") {
      const head = args[2], rawReason = args.slice(3).join(" "), reason = rawReason.trim();
      if (!Number.isSafeInteger(id) || id! <= 0 || typeof head !== "string" || !/^[a-f0-9]{40}$/.test(head) || !reason || rawReason.length > 2048) fail("usage: ahub sdlc accept-departure <task> <head> <reason...>");
      const hub = await connect();
      try {
        const reply = await hub.request({ t: "sdlc", op: "accept-departure", id, head, reason }, 30_000);
        if (!reply.ok) fail(reply.error);
        receiptOutput?.("Accept departure", `task #${id}: plan departure accepted for the reviewed head`);
      } finally { hub.close(); }
      return;
    }
    if (sub === "adopt-merge") {
      const flags = takeFlags(args.slice(2), ["--pr"], []), pr = Number(flags.one["--pr"]);
      if (flags.rest.length || !Number.isSafeInteger(id) || id! <= 0 || !Number.isSafeInteger(pr) || pr <= 0) fail("usage: ahub sdlc adopt-merge <task> --pr <n>");
      const hub = await connect();
      try {
        const reply = await hub.request({ t: "sdlc", op: "adopt-merge", id, pr }, 60_000);
        if (!reply.ok) {
          const reason = typeof reply.error === "string" ? reply.error : "merge adoption failed without a reason; inspect the hub log and retry ahub sdlc adopt-merge";
          if (/unknown SDLC operation|does not know|SDLC readback is console only/.test(reason)) fail(`${reason}; the running hub does not support adopt-merge; upgrade agent-hub and run ahub restart before retrying ahub sdlc adopt-merge`);
          fail(reason);
        }
        receipt("Adopt merge", `task #${id}: merged outside the hub; approved`);
      } finally { hub.close(); }
      return;
    }
    if (sub === "merge") {
      // #786 T1: the guarded merge of one approved task; a person or the configured conductor asks, the daemon re-reads every gate.
      // #899: the decision prints for a person; `--json` is the same view as a document. The presentation flags are read before the
      // request, so an invalid --color refuses before a mutation is sent, and they never reach the hub.
      const split = splitPresentation(args.slice(1)), display = outputOptions(split.flags);
      const task = Number(split.operands[0]), flags = takeFlags(split.operands.slice(1), [], []);
      const dryRun = flags.rest.includes("--dry-run");
      if (flags.rest.some(arg => arg !== "--dry-run") || !Number.isSafeInteger(task) || task <= 0) fail("usage: ahub sdlc merge <task> [--dry-run] [--json]");
      const hub = await connect();
      try {
        const reply = await hub.request({ t: "sdlc", op: "merge", id: task, ...(dryRun ? { dryRun: true } : {}) }, 60_000);
        if (!reply.ok) fail(reply.error);
        const view = { task: reply.task, mode: reply.mode, ran: reply.ran, decision: reply.decision, ...(reply.argv ? { argv: reply.argv } : {}), ...(reply.refused ? { refused: reply.refused } : {}), ...(reply.result ? { result: reply.result } : {}) };
        if (display.json) console.log(JSON.stringify(view, null, 2));
        else printOutput(renderSdlcMerge(view, display.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), display.color);
        if (reply.decision === "refused" || reply.ran && reply.result?.state !== "merged") process.exitCode = 1;
      } finally { hub.close(); }
      return;
    }
    if (sub === "readback") {
      // #1658: a read-back is a report for the person, started and read by the person or the current conductor.
      const options = outputOptions(), words = outputArguments(), op = words[1], target = words[2];
      if (!["start", "show"].includes(op ?? "") || words.length !== 3) fail("usage: ahub sdlc readback start <task> [--json] | ahub sdlc readback show <task> [--json]");
      const task = Number(target);
      if (!Number.isSafeInteger(task) || task <= 0) fail("usage: ahub sdlc readback start <task> [--json] | ahub sdlc readback show <task> [--json]");
      const hub = await connect();
      try {
        const reply = await hub.request({ t: "sdlc", op: op === "start" ? "readback-start" : "readback-show", id: task }, 30_000);
        if (!reply.ok) fail(reply.error, false, undefined, `check ahub sdlc status ${task} for the task's lifecycle receipt, then retry`);
        const view = reply.readback;
        if (options.json) return console.log(JSON.stringify(op === "start" ? reply : view ?? null, null, 2));
        human(renderSdlcReadback, { task, op, reply }, options);
      } finally { hub.close(); }
      return;
    }
    if (sub === "accept") {
      // #481 S1: the person accepts the task's spec issue at its current body; agent shells are refused before this runs.
      const flags = takeFlags(args.slice(2), ["--issue", "--repo"], []);
      const issue = Number(flags.one["--issue"]), repo = flags.one["--repo"];
      if (flags.rest.length || !Number.isSafeInteger(id) || id! <= 0 || !Number.isSafeInteger(issue) || issue <= 0) fail("usage: ahub sdlc accept <task> --issue <n> [--repo owner/repository]");
      const hub = await connect();
      try {
        const reply = await hub.request({ t: "sdlc", op: "accept", id, issue, ...(repo ? { repo } : {}) }, 30_000);
        if (!reply.ok) fail(reply.error);
        // #1658 AC6: the line names the read-back state read before the acceptance; the acceptance proceeds in every state.
        receipt("Accept spec", ...(reply.readback ? [reply.readback] : []),
          `task #${id}: spec issue #${issue} accepted at body edit ${reply.acceptance?.lastEditedAt ?? "never"}`);
      } finally { hub.close(); }
      return;
    }
    if (sub === "record") {
      if (args.length !== 3 || !Number.isSafeInteger(id) || id! <= 0 || Buffer.byteLength(args[2]!) > 32768) fail("usage: ahub sdlc record <task> '<receipt JSON>'");
      let receipt: unknown; try { receipt = JSON.parse(args[2]!); } catch { fail("receipt must be valid JSON"); }
      return console.log(await taskOp("hub_sdlc_record", { id, receipt }));
    }
    // #1856 T1: `--all` belongs to `status` only; without it and without a task, status lists the unsettled tasks.
    const all = sub === "status" && args.includes("--all");
    const operands = all ? args.filter(arg => arg !== "--all") : args;
    const taskId = operands[1] === undefined ? undefined : Number(operands[1]);
    if (!["status", "explain", "export"].includes(sub ?? "") || operands.length > 2 || (["explain", "export"].includes(sub ?? "") && taskId === undefined) || (taskId !== undefined && (!Number.isSafeInteger(taskId) || taskId <= 0))) fail("usage: ahub sdlc status [--all] [task] | explain <task> | export <task>");
    const hub = await connect();
    try {
      const reply = await hub.request({ t: "sdlc", op: sub, ...(taskId === undefined ? {} : { id: taskId }), ...(all ? { all: true } : {}) }, 30_000);
      if (!reply.ok) fail(reply.error);
      // `sdlc export` is a data format by purpose (#814): it stays JSON and never reaches a renderer.
      if (sub === "export") console.log(JSON.stringify(reply, null, 2));
      else if (present!.json) console.log(JSON.stringify(reply, null, 2));
      else human(sub === "explain" ? renderSdlcExplain : renderSdlcStatus, reply);
    } finally { hub.close(); }
  }
