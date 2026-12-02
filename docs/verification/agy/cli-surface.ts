// Private task801 adaptation. Do not run outside the reviewed run-probe.py environment.
import { assertEnvironment, guardPolicy, runOwned, runOwnedTty, safeReceipt, removeOwnedRoot } from "./runtime.ts";
assertEnvironment();
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "../../../src/hub/daemon.ts";
import { profile } from "../../../src/local/sandbox.ts";
import { sbplString as q } from "../../../src/local/deny.ts";
import { realPath } from "../../../src/hub/project.ts";
import { peerChildEnv, stopOwnedProcess, trackGroup } from "../../../src/hub/child-process.ts";

const out = process.env.TASK801_RESULTS!;
const bun = process.env.TASK801_BUN!;
const agyPath = process.env.TASK801_AGY!;
const bundle = join(process.env.TASK801_WT!, "plugins/agent-hub/server.js");
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const personHome = process.env.TASK801_REAL_HOME!; // Real controller home; Bun userInfo follows the isolated HOME.
const realConfigs: [string, string][] = [
  ["agy-settings", join(personHome, ".gemini/antigravity-cli/settings.json")],
  ["agy-config", join(personHome, ".gemini/config/config.json")],
  ["agy-mcp", join(personHome, ".gemini/config/mcp_config.json")],
  ["agy-imports", join(personHome, ".gemini/config/import_manifest.json")],
  ["gemini-legacy-settings", join(personHome, ".gemini/settings.json")],
];

function hashes() {
  return Object.fromEntries(realConfigs.map(([id, file]) => {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error("not a config file");
      const bytes = readFileSync(file);
      if (bytes.length > 524288) throw new Error("config bound");
      return [id, { present: true, sha256: digest(bytes) }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [id, { present: false }];
      throw new Error(`config hash unavailable: ${id}`);
    }
  }));
}

const run = runOwned;


const before = hashes();
const root = realPath(mkdtempSync(join(tmpdir(), "ahub-681-cli-")));
const home = join(root,"home"), cwd = join(root,"project");
for (const dir of [home,cwd]) mkdirSync(dir,{recursive:true});
const executable=realPath(agyPath);
const realHomes = [...new Set([personHome, process.env.TASK801_REAL_HOME_TYPED!].flatMap(home => [home, realPath(home)]))];
const policy=[profile(cwd,false,[home,executable],[],["."]),
 `(deny file-read* file-write* ${realHomes.map(home => `(subpath ${q(home)})`).join(" ")})`,
 `(allow file-read* process-exec (literal ${q(executable)}))`,
 `(allow file-read* file-write* process-exec (subpath ${q(home)}) (subpath ${q(root)}))`].join("\n");
const env=peerChildEnv("agy-cli-probe",{PATH:"/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",HOME:home,TMPDIR:root+"/",USER:"agy-probe",LANG:"en_US.UTF-8",TERM:"dumb",AGY_CLI_DISABLE_AUTO_UPDATE:"1",AGENTHUB_HOME:join(home,".agenthub"),AGENTHUB_PROJECT_DIR:cwd,AGENTHUB_STATE_DIR:join(root,"state"),AMEM_HOME: process.env.AMEM_HOME!, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME!, XDG_DATA_HOME: process.env.XDG_DATA_HOME!, XDG_STATE_HOME: process.env.XDG_STATE_HOME!, XDG_CONFIG_HOME:join(home,".config")});
const result:Record<string,unknown>={};
try {
 result.profileGuards = await guardPolicy(policy,cwd,env);
 
 result.realHomeReadGuard = await run(["/bin/sh","-c",`exec 3<${q(join(personHome,".gemini/antigravity-cli/settings.json"))}`],cwd,env,policy);
 result.binaryWriteOpenGuard = await run(["/usr/bin/python3","-c",`import os; fd=os.open(${JSON.stringify(executable)},os.O_WRONLY); os.close(fd)`],cwd,env,policy);
 // O_WRONLY without O_TRUNC or writes: even an unexpected guard failure cannot change binary bytes.
 if ((result.realHomeReadGuard as any).code===0 || (result.binaryWriteOpenGuard as any).code===0) throw new Error("sandbox guard failed");
 for (const [label,args] of [["version",["--version"]],["help",["--help"]],["acp",["--acp"]],["new",["--new"]],["subcommands",["help"]],["mcpList",["mcp","list"]]] as const) result[label]=await run([executable,...args],cwd,env,policy);
} finally {result.realConfigUnchanged=JSON.stringify(hashes())===JSON.stringify(before);removeOwnedRoot(root);result.temporaryRootRemoved=!existsSync(root);writeFileSync(join(out,"cli-surface.json"),JSON.stringify(safeReceipt(result),null,2)+"\n");}
console.log(JSON.stringify(safeReceipt(result)));
