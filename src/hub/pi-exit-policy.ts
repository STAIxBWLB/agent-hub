import type { PiExit } from "../adapters/pi.ts";

/** #1967 T1: one label per unexpected Pi exit, so the log and the restart rule name the same cause. Never carries task text. */
export function piExitReason(exit: Pick<PiExit, "cause" | "code" | "signal" | "modelProvider">): string {
  if (exit.signal) return `signal:${exit.signal}`;
  if (exit.cause === "session_shutdown" && exit.modelProvider) return `model_select:${exit.modelProvider}`;
  if (exit.cause === "session_shutdown" && exit.code === null) return "session_shutdown";
  if (exit.code !== null) return `code:${exit.code}`;
  return exit.cause;
}

/** A killed or self-shutdown owner has no clean exit code to explain it; the owner may restart once (#1967). A plain exit code keeps the earlier inspect-first rule. */
export const piRestartableReason = (reason: string): boolean => reason.startsWith("signal:") || reason === "session_shutdown" || reason.startsWith("model_select:");

const PI_SAME_CAUSE_WINDOW_MS = 10 * 60_000;

/** Per peer: an owner restarts once after an unexpected exit, and not again while the same cause repeats inside the window. */
export class PiRestartLedger {
  // Keyed by peer and cause, so a different cause never erases the window of an earlier one.
  private readonly last = new Map<string, number>();
  private key(peer: string, reason: string): string { return JSON.stringify([peer, reason]); }
  allow(peer: string, reason: string, now: number): boolean {
    const previous = this.last.get(this.key(peer, reason));
    return !(previous !== undefined && now - previous < PI_SAME_CAUSE_WINDOW_MS);
  }
  record(peer: string, reason: string, now: number): void { this.last.set(this.key(peer, reason), now); }
}
