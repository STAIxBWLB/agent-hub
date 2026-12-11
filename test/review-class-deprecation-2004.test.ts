import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { reviewerRoleRow, rolesRow } from "../src/cli/role-doctor.ts";
import { parseOverlay, parseRouting } from "../src/hub/routing.ts";

const base = '[local]\nfixed_model = "coding"\n[classes.implement]\npeers = ["codex"]\n';

test("#2004 item 3b: a [classes.review] table loads, still parses, and yields exactly one deprecation notice naming the table", () => {
  const routing = parseRouting(base + '[classes.review]\npeers = ["claude"]\n');
  expect(routing.classes.review?.peers).toEqual(["claude"]);
  const notices = (routing.retired ?? []).filter(line => line.includes("[classes.review]"));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("delete the [classes.review] table");
  expect(routing.retired).toHaveLength(1);
});

test("#2004 item 3b: no notice without the table, and none for the unmodified shipped template", () => {
  expect(parseRouting(base).retired ?? []).toEqual([]);
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  expect(parseRouting(template).retired ?? []).toEqual([]);
});

test("#2004 follow-up: a [classes.review] table that only the machine-local overlay sets is named once, the shipped template included", () => {
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  const overlay = { classes: { review: { peers: ["claude"] } } };
  for (const text of [base, template, base + '[classes.review]\npeers = ["claude"]\n']) {
    const routing = parseRouting(text, overlay);
    const notices = (routing.retired ?? []).filter(line => line.includes("[classes.review]"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("routes nothing");
    expect(routing.classes.review?.peers).toEqual(["claude"]);
  }
});

test("#2004 follow-up: an empty [classes.review] table in the machine-local overlay is still named", () => {
  const routing = parseRouting(base, parseOverlay("[classes.review]\n"));
  const notices = (routing.retired ?? []).filter(line => line.includes("[classes.review]"));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("routes nothing");
});

test("#2004 item 3b: an overlay without the table keeps the shipped template quiet", () => {
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  expect(parseRouting(template, { classes: { implement: { peers: ["codex"] } } }).retired ?? []).toEqual([]);
});

test("#2004 item 4: doctor's reviewer row calls a holder audit-only, and nobody holding the role gets no row and no warning", () => {
  const row = reviewerRoleRow({ claude: ["planner"], codex: ["reviewer"] });
  expect(row).toContain("audit-only");
  expect(row).toContain("hub_audit_report");
  expect(row).not.toContain("deprecated");
  expect(reviewerRoleRow({ claude: ["planner"] })).toBeUndefined();
  const roles = rolesRow({ roles: { claude: ["planner"] }, startMode: () => undefined, rostered: () => true });
  expect(roles.ok).toBe(true);
  expect(roles.detail).not.toContain("reviewer can run");
});
