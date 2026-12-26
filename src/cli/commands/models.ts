import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ensureMlx, inspectMlx, stopMlx } from "../../models/mlx.ts";
import { setupOllamaModel } from "../models-setup.ts";
import { renderModelsStatus } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { cwd, outputArguments, outputOptions, printOutput, projectConfig } = context;
  const fail: CommandContext["fail"] = context.fail;
  const action = outputArguments()[0] ?? "status";
  const options = ["status", "start", "setup"].includes(action) ? outputOptions() : undefined;
  let serving: unknown;
  if (action === "status" && options?.json && process.env.AGENTHUB_DOT_SERVING !== undefined) {
    try {
      const hub = await context.connect();
      try { serving = (await hub.request({ t: "status" })).status.serving; }
      finally { hub.close(); }
    } catch { serving = { state: "unavailable", remedy: "Check ahub status or preview the project with ahub doctor --preview-managed-routes ." }; }
  }
  const showStatus = (data: object) => options!.json ? console.log(JSON.stringify(serving ? { ...data, serving } : data, null, 2)) : printOutput(renderModelsStatus(data, options!.columns, Date.now()), options!.color);
  const configured = projectConfig().mlx;
  if (configured.enabled === false) {
    if (action === "status") return showStatus({ state: "disabled", enabled: false });
    if (["setup", "start", "stop"].includes(action)) fail("MLX is disabled by mlx.enabled=false; models commands do not manage shared Ollama");
    fail("usage: ahub models setup|status|start|stop");
  }
  const runtimeDir = configured.runtimeDir ? resolve(cwd, configured.runtimeDir) : join(homedir(), ".agenthub", "runtimes", "mlx");
  const modelPath = configured.modelPath ? resolve(cwd, configured.modelPath) : join(homedir(), ".agenthub", "models", "qwen3-8b-mlx");
  const mlxOptions = configured.provider === "ollama" ? configured : { ...configured, runtimeDir, modelPath };
  if (action === "status") return showStatus(await inspectMlx(mlxOptions));
  if (action === "start") { const handle = await ensureMlx(mlxOptions); return showStatus(handle.status()); }
  if (action === "stop") { await stopMlx(mlxOptions); return console.log("MLX stopped"); }
  if (action !== "setup") fail("usage: ahub models setup|status|start|stop");
  if (configured.provider === "ollama") {
    await setupOllamaModel(configured);
    const handle = await ensureMlx(configured);
    return showStatus(handle.status());
  }
  const python = join(runtimeDir, "bin", "python");
  const run = (argv: string[]) => { const result = spawnSync(argv[0]!, argv.slice(1), { cwd, stdio: "inherit" }); if (result.status !== 0) fail(`models setup failed: ${argv.join(" ")}`); };
  if (!existsSync(python)) run(["uv", "venv", "--python", "3.12", runtimeDir]);
  run(["uv", "pip", "install", "--python", python, "mlx-lm==0.31.3"]);
  run([python, "-c", `from huggingface_hub import snapshot_download; snapshot_download(repo_id='Qwen/Qwen3-8B-MLX-4bit', revision='383413e909f3bc5303ce195ebbdf0339c5a1a2a3', local_dir=${JSON.stringify(modelPath)}, token=False)`]);
  console.log(`MLX runtime and pinned model prepared at ${runtimeDir}`);
}
