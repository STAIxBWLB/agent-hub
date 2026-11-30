import { terminalText } from "../console-state.ts";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { guidanceProbeUsage } from "../help.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect, invokedFrom, liveTest } = context;
  const fail: CommandContext["fail"] = context.fail;
  const { parseGuidanceCommand, validateGuidancePageReply, validateGuidanceDiffReply, validateGuidanceReceipt, renderGuidance, renderGuidanceReceipt } = await import("../guidance.ts");
  const { parseGuidanceVariantV1, GUIDANCE_RECORD_MAX_BYTES } = await import("../../hub/guidance-variants.ts");
  const { parseGuidanceProbeSubcommand, parseGuidanceProbeRegistration, GUIDANCE_PROBE_REGISTRATION_BYTES,
    parseGuidanceProbePublicReceipt, parseGuidanceProbePublicStatus, parseGuidanceProbeReceiptExport, GUIDANCE_PROBE_LIVE_LIMITS, GUIDANCE_PROBE_STOP_TIMEOUT_MS } = await import("../../hub/guidance-probes.ts");
  const { guidanceProbeStatusLines } = await import("../../ui/guidance-view.ts");
  let probeCommand;
  try { probeCommand = parseGuidanceProbeSubcommand(args); } catch { return fail(guidanceProbeUsage(args)); }
  if (probeCommand) {
    if (liveTest) return fail("live-test cannot perform guidance probe operations as the person; use a current person or configured conductor session");
    let registration: ReturnType<typeof parseGuidanceProbeRegistration> | undefined;
    if (probeCommand.op === "register") {
      try {
        const fd = openSync(resolve(invokedFrom, probeCommand.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!fstatSync(fd).isFile()) return fail("the guidance probe file must be a bounded regular JSON file");
          const bytes = Buffer.alloc(GUIDANCE_PROBE_REGISTRATION_BYTES + 1); let got = 0;
          while (got < bytes.length) { const read = readSync(fd, bytes, got, bytes.length - got, null); if (!read) break; got += read; }
          if (got > GUIDANCE_PROBE_REGISTRATION_BYTES) return fail("the guidance probe registration exceeds its derived envelope bound");
          registration = parseGuidanceProbeRegistration(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, got))));
          if (!registration) return fail("invalid guidance probe registration; retain its complete bounded manifest and snapshots without trimming");
        } finally { closeSync(fd); }
      } catch { return fail("cannot read a valid bounded guidance probe registration; check its closed V1 manifest and snapshots"); }
    }
    const hub = await connect();
    try {
      if (!hub.features.includes("guidance_probes")) return fail("running hub lacks guidance_probes; upgrade and restart the hub, then retry ahub guidance");
      if (probeCommand.op === "receipts" && !hub.features.includes("guidance_probe_receipts")) return fail("running hub lacks guidance_probe_receipts; upgrade and restart the hub, then retry ahub guidance probe receipts");
      const request = probeCommand.op === "register" ? { t: "guidance_probe_register", registration: registration! }
        : probeCommand.op === "start" ? { t: "guidance_probe_start", id: probeCommand.id, revision: probeCommand.revision, ...(probeCommand.variantId ? { variantId: probeCommand.variantId } : {}) }
        : probeCommand.op === "cancel" ? { t: "guidance_probe_cancel", id: probeCommand.id, revision: probeCommand.revision }
        : probeCommand.op === "receipts" ? { t: "guidance_probe_receipts", id: probeCommand.id }
        : { t: "guidance_probe_show", id: probeCommand.id };
      const result = await hub.request(request, probeCommand.op === "start" ? GUIDANCE_PROBE_LIVE_LIMITS.elapsedMs + GUIDANCE_PROBE_STOP_TIMEOUT_MS : undefined);
      if (result.ok !== true) {
        const detail = terminalText(result.error ?? "guidance probe outcome is unconfirmed").replace(/[\r\n]+/g, " ").slice(0, 512);
        const nextStep = probeCommand.op === "register" ? "" : `; inspect ahub guidance probe show --id ${probeCommand.id} before any explicit retry`;
        return fail(`${detail}${nextStep}`);
      }
      if (probeCommand.op === "receipts") {
        const exported = parseGuidanceProbeReceiptExport(result.receipts);
        if (!exported) return fail("guidance probe receipts are malformed or fail their digest check; inspect retained probe state before relying on them");
        if (args.includes("--json")) console.log(JSON.stringify(exported, null, 2));
        else for (const line of guidanceProbeStatusLines(exported)) console.log(terminalText(line));
      } else if (probeCommand.op === "show") {
        const status = parseGuidanceProbePublicStatus(result.status);
        if (!status) return fail("guidance probe status is malformed; refresh its id and current task context");
        if (args.includes("--json")) console.log(JSON.stringify(status, null, 2));
        else console.log(`guidance probe ${status.id}: ${status.state}; revision ${status.revision}; evidence ${status.evidence}; workers ${status.counters.workerAttempts}; editors ${status.counters.editorAttempts}; model calls ${status.counters.modelCalls}; tool calls ${status.counters.toolCalls}; token usage ${status.counters.usageUnknown || status.counters.modelCalls === 0 ? "unknown" : status.counters.tokensObservedKnown}; cancelled ${status.cancelRequested ? "yes" : "no"}`);
      } else {
        const receipt = parseGuidanceProbePublicReceipt(result.receipt);
        if (!receipt) return fail("guidance probe receipt is malformed; inspect retained probe state before retrying");
        if (args.includes("--json")) console.log(JSON.stringify(receipt, null, 2));
        else console.log(`guidance probe ${receipt.id}: ${receipt.state}; revision ${receipt.revision}; evidence ${receipt.evidence}${receipt.already ? "; already recorded" : ""}`);
      }
    } finally { hub.close(); }
    return;
  }
  let command; try { command = parseGuidanceCommand(args); } catch (error) { return fail((error as Error).message); }
  if (liveTest && (command.op === "create" || command.op === "withdraw")) return fail("live-test cannot write guidance declarations as the person; use the current task actor without --live-test");
  let variant: ReturnType<typeof parseGuidanceVariantV1> | undefined;
  if (command.op === "create") {
    try {
      const fd = openSync(resolve(invokedFrom, command.file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) return fail("the guidance file must be a bounded regular JSON file");
        const bytes = Buffer.alloc(GUIDANCE_RECORD_MAX_BYTES + 1); let got = 0;
        while (got < bytes.length) { const read = readSync(fd, bytes, got, bytes.length - got, null); if (!read) break; got += read; }
        if (got > GUIDANCE_RECORD_MAX_BYTES) return fail("the guidance file exceeds the 32 KiB input bound");
        variant = parseGuidanceVariantV1(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, got))));
      } finally { closeSync(fd); }
    } catch { return fail("cannot read a valid bounded GuidanceVariantV1 file; check its shape, content id and protected role bytes"); }
  }
  const hub = await connect();
  try {
    if (!hub.features.includes("guidance_views")) return fail("running hub lacks guidance_views; upgrade and restart the hub and refresh the client plugin, then retry ahub guidance");
    const { op, json, ...fields } = command;
    const message = op === "create" ? { variant } : fields;
    const result = await hub.request({ t: `guidance_${op}`, ...message });
    if (result.ok !== true) return fail(`${terminalText(result.error ?? "guidance request is unconfirmed").replace(/[\r\n]+/g, " ").slice(0, 512)}; inspect ahub guidance list for the task before explicitly retrying a write`, result.refusalAudited === true, result.authorityRefused);
    const options = { json };
    if (command.op === "create" || command.op === "withdraw") {
      let receipt;
      try { receipt = validateGuidanceReceipt(result.receipt, command.op === "create" ? { id: variant!.id, taskId: variant!.taskId } : { id: command.id, taskId: command.taskId, status: "withdrawn" }); }
      catch (error) { return fail((error as Error).message); }
      if (options.json) console.log(JSON.stringify(receipt, null, 2)); else console.log(renderGuidanceReceipt(receipt).join("\n"));
    } else {
      let page;
      try { page = command.op === "list" ? validateGuidancePageReply(result.guidance, command) : validateGuidanceDiffReply(result.guidance, command); }
      catch { return fail("guidance reply is unavailable or malformed; refresh the task scope and upgrade the hub/client before retrying"); }
      if (options.json) console.log(JSON.stringify(page, null, 2)); else console.log(renderGuidance(page).join("\n"));
    }
  } finally { hub.close(); }
}
