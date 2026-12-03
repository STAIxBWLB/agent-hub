// #1830 S5h: the research-*-recovery fixtures' shared prelude, moved unchanged. Both functions are the text the fixtures repeated; only the temp prefix, the realPath choice and the project name are parameters.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../../src/hub/project.ts";
import type { Board } from "../../src/hub/board.ts";
import { USER } from "../../src/hub/envelope.ts";
import { campaignHash, parseResearchCampaign } from "../../src/hub/research-campaign.ts";

const ENV_KEYS = ["HOME", "CLAUDE_CONFIG_DIR", "AGENTHUB_HOME", "AMEM_HOME", "KIMI_CODE_HOME"] as const;

/**
 * A temp project root with `state/` and `.agenthub/`, one directory per hub environment variable pointed inside it, and the given config files written 0600.
 * `dispose()` restores the saved environment first and then removes the root, the order the fixtures' own `close` used.
 */
export function isolatedHubRoot(prefix: string, files: Record<string, unknown> | undefined, options: { realPath?: boolean } = {}) {
  const made = mkdtempSync(join(tmpdir(), prefix));
  const root = options.realPath ? realPath(made) : made, stateDir = join(root, "state");
  mkdirSync(stateDir);
  const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    const dir = join(root, key.toLowerCase());
    mkdirSync(dir);
    process.env[key] = dir;
  }
  const configDir = join(root, ".agenthub");
  mkdirSync(configDir);
  for (const [name, body] of Object.entries(files ?? {})) writeFileSync(join(configDir, name), JSON.stringify(body), { mode: 0o600 });
  const dispose = () => {
    for (const key of ENV_KEYS) { const previous = savedEnv[key]; if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, stateDir, configDir, dispose };
}

/** The parent plan task and the one-unit campaign draft `rc-000000000001` every recovery fixture starts from. */
export function seedResearchDraft(board: Board, project: string) {
  const parent = board.propose(USER, { title: "Research recovery fixture", class: "plan", backlog: true });
  const contract = parseResearchCampaign({ question: "Which observations distinguish the alternatives?", scope: "Isolated recovery fixture", exclusions: [], sourceIds: [],
    units: [{ id: "discovery", round: 0, question: "Collect observations", perspective: "Independent", requiredOutput: "Evidence list", sourceIds: [], dependsOn: [], purpose: "discovery" }],
    deliverableSections: [], stopPolicy: { maxUnits: 1, maxFollowUpRounds: 0, deadline: "2030-01-01T00:00:00Z" } });
  board.saveResearchCampaignDraft({ id: "rc-000000000001", project, parentTaskId: parent.id, revision: 1, status: "draft", contract,
    hash: campaignHash(contract), private: false, createdBy: USER, createdAt: 1 }, undefined, parent.history.length);
  return { parent, contract };
}
