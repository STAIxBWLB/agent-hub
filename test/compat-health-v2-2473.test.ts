import { expect, test } from "bun:test";
import { managedGroup } from "../scripts/compat-publish-run.ts";

// #2473 E1: the watcher's publisher-health read must accept the publisher's own v2 PRs (one-id and group) and still flag a hand-edited head.
const head = "a".repeat(40), tree = "d".repeat(40), base = "c".repeat(40), sha256 = "e".repeat(64);
const owner = (ids: string[], version: string, h = head) => ({ ids, version, sourceBaseSha: base, head: h, tree,
  receipts: ids.map(id => ({ id, receiptPath: `docs/verification/2026-12-06-compat-${id}-${version}.md`, receiptSha256: sha256 })), unlisted: [] as { id: string; cause: string }[] });
const pr = (number: number, ids: string[], version: string, sha: string, body: string, title?: string) => ({ number, state: "open", created_at: "2026-12-01T00:00:00Z",
  title: title ?? (ids.length > 1 ? `chore(compat): verify ${ids.join("+")} ${version}` : `chore(compat): verify ${ids[0]} ${version}`), user: { login: "github-actions[bot]", type: "Bot" },
  head: { ref: `compat/${ids.join("+")}-${version}`, sha, repo: { full_name: "o/r" } }, base: { ref: "main" }, body });
const read = async (open: unknown[]) => (await import("../scripts/agent-compat-watch.ts")).publisherHealth("o/r", async (url: string) => ({ json: async () => url.includes("state=open") ? open : [] }));

test("a healthy v2 one-id PR and a healthy group PR raise no health alarm", async () => {
  const one = pr(1, ["pi"], "1.6.1", head, managedGroup(owner(["pi"], "1.6.1")));
  const group = pr(2, ["pi", "qwen"], "1.6.1", head, managedGroup(owner(["pi", "qwen"], "1.6.1")));
  expect((await read([one, group])).blocking).toEqual([]);
});

test("a v2 one-id PR and a group PR whose head was changed by hand block, naming the first id and the version", async () => {
  const one = pr(1, ["pi"], "1.6.1", "b".repeat(40), managedGroup(owner(["pi"], "1.6.1")));
  const group = pr(2, ["pi", "qwen"], "1.6.2", "b".repeat(40), managedGroup(owner(["pi", "qwen"], "1.6.2")));
  expect((await read([one, group])).blocking).toEqual([
    { number: 1, branch: "compat/pi-1.6.1", id: "pi", version: "1.6.1" },
    { number: 2, branch: "compat/pi+qwen-1.6.2", id: "pi", version: "1.6.2" }]);
});

test("a v2 PR whose marker is forged or whose title differs stops the publisher for every id", async () => {
  const forged = pr(1, ["pi", "qwen"], "1.6.1", head, "not a marker");
  const retitled = pr(2, ["pi"], "1.6.2", head, managedGroup(owner(["pi"], "1.6.2")), "chore(compat): verify pi 9.9.9");
  expect((await read([forged, retitled])).blocking).toEqual([
    { number: 1, branch: "compat/pi+qwen-1.6.1", id: "pi", version: "1.6.1", wide: "bot-marker" },
    { number: 2, branch: "compat/pi-1.6.2", id: "pi", version: "1.6.2", wide: "bot-provenance" }]);
});
