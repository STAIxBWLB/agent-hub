import { expect } from "bun:test";
import type { Board } from "../../src/hub/board.ts";
import { BasePeer } from "../../src/hub/peers.ts";
import type { Tasks } from "../../src/hub/tasks.ts";
import { until3000MsAt10Ms } from "./until.ts";

export class BacklogReadyPeer extends BasePeer {
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver() {}
}

export async function expectReadyPull(f: { board: Board; tasks: Tasks }, id: number, enabled: boolean) {
  await Promise.resolve();
  await until3000MsAt10Ms(() => f.tasks.autoPullsPending() === 0);
  const card = f.board.get(id)!;
  if (enabled) {
    expect(card.state).toBe("proposed");
    expect(card.owner).toBeTruthy();
    expect(card.offer?.owner).toBe(card.owner!);
    expect(card.history.find(entry => entry.event === "backlog pulled")?.note).toContain("auto_pull: backlog ready");
  } else {
    expect(card.state).toBe("backlog");
    expect(card.owner).toBeNull();
  }
}
