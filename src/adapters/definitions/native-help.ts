import { describe } from "../compat.ts";

export const PI_RECEIPT_USAGE = "ahub pi --abandon-receipts [--confirm <fingerprint>]";

/** CLI presentation and declaration facts shared by help and the executable definitions. */
export const NATIVE_CLI_HELP = {
  claude: { kind: "claude", projection: { helpRank: 0 }, cli: { usage: [["ahub claude [--print-command] [--unattended] [args...]", "launch Claude Code with the hub channel", "launch Claude Code with the hub channel"]] }, instances: { mode: "external", roles: ["planner", "implementer", "verifier", "reviewer"] } },
  codex: { kind: "codex", projection: { helpRank: 1 }, cli: { usage: [["ahub codex [--print-command] [--unattended] [args...]", "start the Codex adapter and attach the TUI", "start the Codex adapter and attach the TUI"]] }, instances: { mode: "headless" } },
  kimi: { kind: "kimi", projection: { helpRank: 2 }, cli: { usage: [["ahub kimi [--print-command] [--mode tui|headless] [--model <alias>]", "default: Kimi's own TUI, pull-only via hub_inbox; no push, steer, watchdog, console approvals or automatic quota handoff. Select headless for ACP", "start Kimi in its own TUI, or headless over ACP"]] }, instances: { mode: "headless" } },
  pi: { kind: "pi", projection: { helpRank: 6 }, cli: { usage: [
    [`${PI_RECEIPT_USAGE} | [--print-command] [--mode headless|tui | --headless] [--backend auto|dgx|mlx] [--model <alias>] [--session-id <id>] [--session-file <path>] [--replace-session]`,
      "start Pi: its TUI in this terminal unless --headless or the start mode setting (peers.pi.start_mode) says headless; without a terminal the hub opens one or says how. A person can instead run ahub pi --abandon-receipts to list pending tool calls by session. Confirm the exact fingerprint to block replay permanently. Effects may already have occurred. This command leaves Pi offline.",
      "start Pi in a terminal, or headless"],
  ] }, instances: { mode: "headless" } },
  local: { kind: "local", projection: { helpRank: 7 }, cli: { usage: [["ahub local [--route <id> | --model <id>]", "start the hub-native worker on the self-hosted models (routing.toml)", "start the hub-native worker on self-hosted models"]] }, instances: { mode: "headless" } },
  jcode: { kind: "jcode", projection: { helpRank: 3 }, cli: { usage: [["ahub jcode [--mode tui|headless] [--model <alias>] [--provider-profile <name>] [--session-id <id>] [--print-command]", "optional Jcode (roster.jcode, default off): its TUI on the hub-owned ACP session, opened once that session is saved; --mode headless for ACP only; native policy unmanaged, no hub sandbox", "start optional Jcode, in its TUI or headless"]] }, instances: { mode: "headless", nativeHome: true } },
  qwen: { kind: "qwen", projection: { helpRank: 5 }, cli: { usage: [["ahub qwen [--mode headless|tui] [--model <alias>] [--session-id <id>] [--print-command]", `start optional Qwen Code ACP (${describe("qwen")}; roster.qwen, default off); --mode tui runs Qwen's own TUI in this terminal, driven through its dual-output files (${describe("qwen-dual")}); a hub deny ends the turn without an answer and a stalled turn is stopped with Esc in the Qwen terminal`, "start optional Qwen Code, headless or in its TUI"]] }, instances: { mode: "headless" } },
  agy: { kind: "agy", projection: { helpRank: 4 }, cli: { usage: [["ahub agy [--print-command | --dry-run] [args...]", "optional Antigravity CLI 1.4.x TUI (1.4.2 verified) in this terminal (roster.agy, default off): pull-only via hub_inbox, implementer/verifier only; native permissions unmanaged, no hub sandbox", "start optional Antigravity CLI in this terminal"]] } },
} as const;

/** Ranked definitions sort before unranked definitions; ties retain source order. */
export function isBuiltinAdapterKind(kind: string): kind is keyof typeof NATIVE_CLI_HELP {
  return Object.hasOwn(NATIVE_CLI_HELP, kind);
}

export function compareNativeRank(left: number | undefined, right: number | undefined): number {
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  return left - right;
}
