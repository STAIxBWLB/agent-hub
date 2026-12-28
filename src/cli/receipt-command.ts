// #1824 (issue #2597): `ahub task receipt-propose` and `receipt-show`. One JSON object on redirected stdin, a typed yes on the
// controlling terminal, then an HMAC answer to the daemon's challenge. Nothing sensitive is on argv and no error echoes a value.
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { authorizationMac, loadScopeKey, parseExact, requestSha, RECEIPT_REQUEST_LIMIT, type ReceiptOperation } from "../hub/private-receipts.ts";
import type { ControlClient } from "../hub/control-client.ts";

const KEYS: Record<ReceiptOperation, readonly string[]> = { "receipt-propose": ["commitment", "class", "title", "detail"], "receipt-show": ["commitment"] };
const MESSAGE: Record<ReceiptOperation, string> = { "receipt-propose": "receipt_propose", "receipt-show": "receipt_show" };
const PROMPT: Record<ReceiptOperation, string> = {
  "receipt-propose": "Create one task with a private receipt from the request on stdin? The request is not shown. Type yes to continue: ",
  "receipt-show": "Look up one private receipt from the request on stdin? The request is not shown. Type yes to continue: ",
};

async function readStdin(): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const part = Buffer.from(chunk);
    bytes += part.length;
    if (bytes > RECEIPT_REQUEST_LIMIT) return undefined;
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

export async function runReceipt(operation: ReceiptOperation, role: string, stateDir: string, connect: () => Promise<ControlClient>, fail: (message: string) => never, confirm: (prompt: string) => boolean = confirmOnTerminal): Promise<void> {
  if (role !== "console" || process.env.CLAUDECODE || process.env.CODEX_HOME && process.env.CODEX_SANDBOX) return fail("Receipts are the person's own console command; run it from a terminal with no agent markers.");
  if (process.stdin.isTTY) return fail(`Use ahub task ${operation} with one JSON object on redirected stdin (${KEYS[operation].join(", ")}).`);
  const bytes = await readStdin();
  if (bytes === undefined || !parseExact(bytes, KEYS[operation])) return fail(`The request must be one JSON object with exactly ${KEYS[operation].join(", ")}, at most ${RECEIPT_REQUEST_LIMIT} bytes of UTF-8.`);
  const scopeKey = loadScopeKey(stateDir);
  if (!scopeKey) return fail("Private receipts are not enabled for this project, or the scope key file is unsafe.");
  if (!confirm(PROMPT[operation])) return fail("Not confirmed on the controlling terminal; nothing was sent.");
  const hub = await connect();
  try {
    if (!hub.features.includes("private_receipts")) return fail("This hub does not support private receipts; restart it first.");
    const issued = await hub.request({ t: "receipt_challenge", op: operation });
    if (!issued.ok) return fail(String(issued.error ?? "the challenge was refused"));
    const mac = authorizationMac(scopeKey, operation, issued.challenge, requestSha(bytes));
    const reply = await hub.request({ t: MESSAGE[operation], request: bytes, challenge: issued.challenge, mac });
    if (!reply.ok) return fail(String(reply.error ?? "refused"));
    const { t: _t, ok: _ok, rid: _rid, ...answer } = reply;
    console.log(JSON.stringify(answer));
  } catch { return fail(operation === "receipt-propose" ? "The outcome is unknown: run ahub task receipt-show with the same commitment." : "The lookup did not complete; run it again."); }
  finally { hub.close(); }
}
