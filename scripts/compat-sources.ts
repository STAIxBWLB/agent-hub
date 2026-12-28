// #2473 E1: the public source of each id, as data only (no imports), so the watcher and the Node preparation script share one definition.
// The watcher re-exports it; COMPAT stays the one version policy (#691). `pi` is a hook: it is watched only once COMPAT carries the entry.
export type WatchSource = { kind: "npm"; pkg: string } | { kind: "github"; repo: string } | { kind: "none" };

// The public source of each id, kept beside COMPAT, which stays the one version policy (#691). `pi` is a hook: it is
// watched only once COMPAT carries the entry, which #843 AC2 adds in another PR.
export const SOURCES: Record<string, WatchSource> = {
  "claude-implementer": { kind: "npm", pkg: "@anthropic-ai/claude-code" },
  "codex-review": { kind: "npm", pkg: "@openai/codex" },
  "kimi-review": { kind: "npm", pkg: "@moonshot-ai/kimi-code" },
  "kimi-tui": { kind: "npm", pkg: "@moonshot-ai/kimi-code" },
  jcode: { kind: "github", repo: "1jehuang/jcode" },
  agy: { kind: "none" },
  qwen: { kind: "npm", pkg: "@qwen-code/qwen-code" },
  "qwen-dual": { kind: "npm", pkg: "@qwen-code/qwen-code" },
  pi: { kind: "npm", pkg: "@earendil-works/pi-coding-agent" },
  // #1808: the capability listings follow the published CLIs of kimi-review, qwen and codex-review; the id limit is sixteen now, so they are watched.
  "kimi-capabilities": { kind: "npm", pkg: "@moonshot-ai/kimi-code" },
  "qwen-capabilities": { kind: "npm", pkg: "@qwen-code/qwen-code" },
  "codex-capabilities": { kind: "npm", pkg: "@openai/codex" },
  "codex-appserver": { kind: "npm", pkg: "@openai/codex" },
  "kimi-acp": { kind: "npm", pkg: "@moonshot-ai/kimi-code" },
  "claude-channel": { kind: "npm", pkg: "@anthropic-ai/claude-code" },
  // #1808 T4: the Orca desktop app publishes GitHub releases, not an npm package; its CLI ships inside the app.
  "orca-cli": { kind: "github", repo: "stablyai/orca" },
};
