import { expect, test } from "bun:test";
import { createProjectAdapterCatalog } from "../src/adapters/registry.ts";

test("declared headless factory facts match every builtin and configured runtime definition", () => {
  const catalog = createProjectAdapterCatalog({
    fixtureacp: { transport: "acp", command: "fixture", displayName: "ACP fixture", roles: ["implementer"] },
    fixtureprint: {
      transport: "print", command: "/bin/sh", args: ["-c", "printf fixture", "{prompt}"],
      versionArgs: ["-c", "printf fixture-v1"], versionPin: "fixture-v1",
      displayName: "Print fixture", timeoutS: 2, roles: ["reviewer"],
    },
    fixturepull: {
      transport: "pull", command: "fixture", versionArgs: ["--version"],
      displayName: "Pull fixture", roles: ["implementer"],
    },
  });
  expect(catalog.definitions.filter(row => row.kind.startsWith("fixture"))).toHaveLength(3);
  for (const base of catalog.definitions) {
    for (const definition of [base, base.reviewerVariant, base.headlessVariant]) {
      if (definition) expect(catalog.declaredHeadlessFactory?.(definition), definition.displayName)
        .toBe(definition.start.create !== undefined);
    }
  }
});
