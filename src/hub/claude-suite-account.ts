import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { homeTag } from "./home-tag.ts";
import { realPath } from "./project.ts";
import { DEFAULT_ACCOUNT_LABEL, labelForHome, type Accounts } from "./accounts.ts";

export interface ClaudeSuiteAccount {
  label: string;
  homeProof: string;
}

function validLabel(label: unknown): label is string {
  return typeof label === "string" && /^(?!org-)[a-z][a-z0-9-]{0,47}$/.test(label);
}

// used-by: test/suite-launch-plan.test.ts
export function claudeSuiteAccount(label: unknown, home: unknown): ClaudeSuiteAccount | undefined {
  if (!validLabel(label) || typeof home !== "string" || !isAbsolute(home) || Buffer.byteLength(home) > 4096 || /\p{Cc}/u.test(home)) return;
  try {
    const homeProof = createHash("sha256").update(JSON.stringify([home, realPath(home)])).digest("hex");
    return { label, homeProof };
  } catch { return; }
}

export function readClaudeSuiteAccount(raw: unknown): ClaudeSuiteAccount | undefined {
  const value = raw as Partial<ClaudeSuiteAccount> | undefined;
  if (!validLabel(value?.label) || typeof value.homeProof !== "string" || !/^[a-f0-9]{64}$/.test(value.homeProof)) return;
  return { label: value.label, homeProof: value.homeProof };
}

interface ClaudeUsageReading {
  peer?: unknown;
  launchId?: string;
  sessionId?: string;
  home?: unknown;
  at?: number;
  rate_limits?: unknown;
}

export function createClaudeSuiteAccounts(log: (line: string) => void) {
  type Launch = { launchId: string; label?: string; tag?: string; reported: boolean; seen?: number };
  const launches = new Map<string, Launch>();
  const staged = new WeakMap<object, Launch>();
  return {
    stage(socket: object, peer: string, launchId: string, recorded: ClaudeSuiteAccount, home: unknown, kind: string, accounts: Accounts | undefined): string | undefined {
      const declared = labelForHome(home, kind, accounts);
      const reserved = Object.hasOwn(accounts ?? {}, recorded.label) ? accounts?.[recorded.label] : undefined;
      const proven = typeof home === "string" && claudeSuiteAccount(recorded.label, home)?.homeProof === recorded.homeProof;
      const conflict = reserved && (reserved.kind !== kind || declared !== recorded.label);
      const label = proven && !conflict && declared === DEFAULT_ACCOUNT_LABEL ? recorded.label : undefined;
      const previous = launches.get(peer);
      const reported = previous?.launchId === launchId && previous.reported;
      if (!label && !reported && (!proven || conflict || declared !== recorded.label)) {
        log(proven ? "Suite Claude account label conflicts with hub account configuration. Using the configured lookup. Check accounts in .agenthub/config.local.json."
          : "Suite Claude account home did not match launch evidence. Using the configured lookup. Check CLAUDE_CONFIG_DIR before relaunching.");
      }
      staged.set(socket, { launchId, ...(label ? { label, tag: homeTag(home as string) } : {}), reported: reported || !label });
      return label;
    },
    activate(socket: object, peer: string): void {
      const launch = staged.get(socket);
      if (launch) launches.set(peer, launch);
      else launches.delete(peer);
    },
    poll(stateDir: string, report: (label: string, usage: ClaudeUsageReading, at: number) => void): void {
      for (const [peer, launch] of launches) {
        if (!launch.label || !launch.tag) continue;
        try {
          const file = join(stateDir, `claude-usage.${launch.tag}.json`);
          const mtime = statSync(file).mtimeMs;
          if (launch.seen === mtime) continue;
          const usage: ClaudeUsageReading = JSON.parse(readFileSync(file, "utf8"));
          if (usage.peer !== peer || usage.launchId !== launch.launchId || usage.home !== launch.tag) continue;
          report(launch.label, usage, Number(usage.at) || mtime);
          launch.seen = mtime;
        } catch { /* The attested home may have no statusline reading yet. */ }
      }
    },
    reading(peer: string, launchId: string, tag: unknown): string | null | undefined {
      const launch = launches.get(peer);
      if (launch?.launchId !== launchId) return undefined;
      return launch.tag === tag ? launch.label ?? null : null;
    },
  };
}
