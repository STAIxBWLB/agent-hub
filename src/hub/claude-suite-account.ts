import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { homeTag } from "./home-tag.ts";
import { realPath } from "./project.ts";
import { DEFAULT_ACCOUNT_LABEL, labelForHome, type Accounts } from "./accounts.ts";

export interface ClaudeSuiteAccount {
  label: string;
  homeProof: string;
}

function validLabel(label: unknown): label is string {
  return typeof label === "string" && /^(?!default$|org-)[a-z][a-z0-9-]{0,47}$/.test(label);
}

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

export function createClaudeSuiteAccounts(log: (line: string) => void) {
  const launches = new Map<string, { launchId: string; label?: string; tag?: string; reported: boolean }>();
  return {
    attach(peer: string, launchId: string, recorded: ClaudeSuiteAccount, home: unknown, kind: string, accounts: Accounts | undefined): string | undefined {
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
      launches.set(peer, { launchId, ...(label ? { label, tag: homeTag(home as string) } : {}), reported: reported || !label });
      return label;
    },
    reading(peer: string, launchId: string, tag: unknown): string | null | undefined {
      const launch = launches.get(peer);
      if (launch?.launchId !== launchId) return undefined;
      return launch.tag === tag ? launch.label ?? null : null;
    },
  };
}
