import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delegateUpgrade, setupRepair } from "../src/cli/upgrade-coordinator.ts";
import { VERSION } from "../src/version.ts";

test("npm setup stays direct and an untrusted compiled tree gives a versioned repair without writes", async () => {
  const home = mkdtempSync(join(tmpdir(), "setup-coordinator-"));
  try {
    const binary = join(home, "ahub");
    expect(setupRepair()).toBe("ahub setup");
    expect(setupRepair(undefined, binary)).toBe(`bun x --package @staix/agent-hub@${VERSION} ahub setup`);
    expect(setupRepair("0.1.0", binary)).toBe(`bun x --package @staix/agent-hub@${VERSION} ahub setup`);
    expect(setupRepair("1.2.3; echo bad", binary)).toBe(`bun x --package @staix/agent-hub@${VERSION} ahub setup`);
    await expect(delegateUpgrade(binary, ["setup", "--yes"], home)).rejects.toThrow("no trusted matching");
    expect(readdirSync(home)).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
