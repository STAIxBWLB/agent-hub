import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "<worktree>/src/hub/daemon.ts";
import { profile } from "<worktree>/src/local/sandbox.ts";
import { sbplString as q } from "<worktree>/src/local/deny.ts";
import { realPath } from "<worktree>/src/hub/project.ts";
import { peerChildEnv, stopOwnedProcess, trackGroup } from "<worktree>/src/hub/child-process.ts";

const out = "<scratch>";
const bun = "/opt/homebrew/Cellar/bun/1.4.3/bin/bun";
const agyPath = "<agy>";
const bundle = "<worktree>/plugins/agent-hub/server.js";
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const personHome = "<home>"; // Real controller home; Bun userInfo follows the isolated HOME.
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

async function run(argv: string[], cwd: string, env: NodeJS.ProcessEnv, policy: string) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string; cleanup: boolean }>((resolve, reject) => {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", policy, ...argv], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", size = 0, done = false, failed = false;
    const finish = async (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { await stopOwnedProcess(child, { group: true, termMs: 100, killMs: 1000 }); }
      catch { reject(new Error("owned process cleanup unconfirmed")); return; }
      resolve({ code: failed ? null : code, stdout, stderr, cleanup: true });
    };
    const timer = setTimeout(() => { failed = true; void finish(null); }, 25000);
    const take = (kind: "stdout" | "stderr", data: Buffer) => {
      size += data.length;
      if (size > 65536) { failed = true; void finish(null); return; }
      if (kind === "stdout") stdout += data.toString(); else stderr += data.toString();
    };
    child.once("spawn", () => trackGroup(child));
    child.stdout.on("data", data => take("stdout", data));
    child.stderr.on("data", data => take("stderr", data));
    child.once("error", () => { failed = true; void finish(null); });
    child.once("close", code => { void finish(code); });
  });
}


const before = hashes();
const root = realPath(mkdtempSync(join(tmpdir(), "ahub-681-cli-")));
const home = join(root,"home"), cwd = join(root,"project");
for (const dir of [home,cwd]) mkdirSync(dir,{recursive:true});
const executable=realPath(agyPath);
const policy=[profile(cwd,false,[home,executable],[],["."]),
 `(deny file-read* file-write* (subpath ${q(personHome)}))`,
 `(allow file-read* process-exec (literal ${q(executable)}))`,
 `(allow file-read* file-write* process-exec (subpath ${q(home)}) (subpath ${q(root)}))`].join("\n");
const env=peerChildEnv("agy-cli-probe",{PATH:"/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",HOME:home,TMPDIR:root+"/",USER:"agy-probe",LANG:"en_US.UTF-8",TERM:"dumb",AGY_CLI_DISABLE_AUTO_UPDATE:"1",AGENTHUB_HOME:join(home,".agenthub"),AGENTHUB_PROJECT_DIR:cwd,AGENTHUB_STATE_DIR:join(root,"state"),XDG_CONFIG_HOME:join(home,".config")});
const result:Record<string,unknown>={};
try {
 writeFileSync(join(out,"cli-profile.sb"),policy);
 result.realHomeReadGuard = await run(["/bin/sh","-c",`exec 3<${q(join(personHome,".gemini/antigravity-cli/settings.json"))}`],cwd,env,policy);
 result.binaryWriteOpenGuard = await run(["/usr/bin/python3","-c",`import os; fd=os.open(${JSON.stringify(executable)},os.O_WRONLY); os.close(fd)`],cwd,env,policy);
 // O_WRONLY without O_TRUNC or writes: even an unexpected guard failure cannot change binary bytes.
 if ((result.realHomeReadGuard as any).code===0 || (result.binaryWriteOpenGuard as any).code===0) throw new Error("sandbox guard failed");
 for (const [label,args] of [["version",["--version"]],["help",["--help"]],["acp",["--acp"]],["new",["--new"]],["subcommands",["help"]]] as const) result[label]=await run([executable,...args],cwd,env,policy);
} finally {result.realConfigUnchanged=JSON.stringify(hashes())===JSON.stringify(before);rmSync(root,{recursive:true,force:true});result.temporaryRootRemoved=!existsSync(root);writeFileSync(join(out,"cli-surface.json"),JSON.stringify(result,null,2)+"\n");}
console.log(JSON.stringify(result));
