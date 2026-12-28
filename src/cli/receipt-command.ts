// #1824 (issue #2597): `ahub task receipt-propose` and `receipt-show`. One JSON object on redirected stdin, a typed yes on the
// controlling terminal, then an HMAC answer to the daemon's challenge. Nothing sensitive is on argv and no error echoes a value.
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { authorizationMac, loadScopeKey, parseExact, requestSha, RECEIPT_REQUEST_LIMIT, RECEIPT_TOO_LARGE, type ReceiptOperation } from "../hub/private-receipts.ts";
import type { ControlClient } from "../hub/control-client.ts";

const KEYS: Record<ReceiptOperation, readonly string[]> = { "receipt-propose": ["commitment", "class", "title", "detail"], "receipt-show": ["commitment"] };
const MESSAGE: Record<ReceiptOperation, string> = { "receipt-propose": "receipt_propose", "receipt-show": "receipt_show" };
const PROMPT: Record<ReceiptOperation, string> = {
  "receipt-propose": "Create one task with a private receipt from the request on stdin? The request is not shown. Type yes to continue: ",
  "receipt-show": "Look up one private receipt from the request on stdin? The request is not shown. Type yes to continue: ",
};

/** `null` is a request over the byte limit, read no further; `undefined` is anything else unusable. */
async function readStdin(): Promise<string | undefined | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const part = Buffer.from(chunk);
    bytes += part.length;
    if (bytes > RECEIPT_REQUEST_LIMIT) return null;
    chunks.push(part);
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); } catch { return undefined; }
}

/** Ask on the controlling terminal itself, never on stdin. A process without one cannot confirm. */
export function confirmOnTerminal(prompt: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync("/dev/tty", "r+");
    writeSync(fd, prompt);
    const buffer = Buffer.alloc(16);
    const read = readSync(fd, buffer, 0, 16, null);
    return buffer.subarray(0, read).toString("utf8").trim().toLowerCase() === "yes";
  } catch { return false; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

export async function runReceipt(operation: ReceiptOperation, role: string, stateDir: string, connect: () => Promise<ControlClient>, fail: (message: string) => never, confirm: (prompt: string) => boolean = confirmOnTerminal, io: { read: () => Promise<string | undefined | null>; redirected: boolean } = { read: readStdin, redirected: !process.stdin.isTTY }): Promise<void> {
  if (role !== "console") return fail("Receipts are the person's own console command; run it from a terminal with no agent markers.");
  if (!io.redirected) return fail(`Use ahub task ${operation} with one JSON object on redirected stdin (${KEYS[operation].join(", ")}).`);
  const bytes = await io.read();
  if (bytes === null || typeof bytes === "string" && Buffer.byteLength(bytes, "utf8") > RECEIPT_REQUEST_LIMIT) return fail(RECEIPT_TOO_LARGE);
  if (bytes === undefined || !parseExact(bytes, KEYS[operation])) return fail(`Send one JSON object on stdin with exactly ${KEYS[operation].join(", ")}, at most ${RECEIPT_REQUEST_LIMIT} bytes of UTF-8, then run the command again.`);
  const scopeKey = loadScopeKey(stateDir);
  if (!scopeKey) return fail("Private receipts are not enabled for this project, or receipt-scope.key is unsafe: create it in the state directory as a regular file you own, mode 0600, one link, exactly 64 lowercase hex characters and no newline (see docs/design/task-board.md, Private creation receipts).");
  if (!confirm(PROMPT[operation])) return fail("Not confirmed on the controlling terminal and nothing was sent: run the command again from a terminal and type yes to confirm.");
  const hub = await connect();
  try { await submitReceipt(operation, bytes, scopeKey, hub, fail); } finally { hub.close(); }
}

/** The part after the person's confirmation: challenge, authorization, request, and an answer that tells a definite refusal from an unknown outcome. */
// Fixed daemon texts (they echo no request value) are longest under 400 characters: the cap only guards a transport error of unknown length.
const bounded = (value: unknown): string => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 1000);

export async function submitReceipt(operation: ReceiptOperation, bytes: string, scopeKey: string, hub: Pick<ControlClient, "features" | "request">, fail: (message: string) => never): Promise<void> {
  if (!hub.features.includes("private_receipts")) return fail("This hub does not support private receipts; run ahub restart (or ahub kill && ahub up) first.");
  const proposing = operation === "receipt-propose";
  let issued: any, reply: any;
  try { issued = await hub.request({ t: "receipt_challenge", op: operation }); } catch { issued = undefined; }
  // Before the request itself nothing was sent, so a failure here is safe to repeat.
  if (!issued?.ok && issued?.definite === true && issued.error) return fail(bounded(issued.error));
  if (!issued?.ok) return fail(`${bounded(issued?.error) || "no answer to the challenge"}: ${proposing ? "no proposal was sent" : "no lookup ran"} and nothing was changed; check ahub status for the hub, then run the command again.`);
  try { reply = await hub.request({ t: MESSAGE[operation], request: bytes, challenge: issued.challenge, mac: authorizationMac(scopeKey, operation, issued.challenge, requestSha(bytes)) }); } catch { reply = undefined; }
  if (reply?.ok) { const { t: _t, ok: _ok, rid: _rid, ...answer } = reply; console.log(JSON.stringify(answer)); return; }
  // A definite refusal carries its own cause and next step and wrote nothing.
  if (reply?.definite === true && reply.error) return fail(bounded(reply.error));
  const cause = reply?.error ? ` (${bounded(reply.error)})` : "";
  // Anything else (a timeout, a closed connection, a failed send) may follow a commit: never resubmit before the lookup.
  if (proposing) return fail(`The outcome is unknown${cause}: the task may already exist. Run ahub task receipt-show with the same commitment before any resubmission.`);
  return fail(`The lookup did not complete${cause} and nothing was changed: run ahub task receipt-show again with the same commitment, and do not resubmit a proposal before it answers.`);
}
