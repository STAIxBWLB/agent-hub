import { CODEX_LAUNCH_POLICY } from "./native-launch-policy.ts";
import type { LaunchContext, LaunchPlan } from "../registry-types.ts";
import { nativeLaunchArguments, nativeLaunchPlan } from "./native-cli-launch-common.ts";

export { CODEX_LAUNCH_POLICY };
export function codexNativeLaunch(ctx: LaunchContext): LaunchPlan {
  const { passthrough, unattended, warning } = nativeLaunchArguments("codex", ctx, CODEX_LAUNCH_POLICY);
  if (!ctx.proxyUrl) throw new Error("codex proxy url is missing");
  return nativeLaunchPlan({
    cmd: ctx.codexBin ?? "codex",
    args: ["--enable", "tui_app_server", "--remote", ctx.proxyUrl, ...(ctx.launchTokenEnv ? ["--remote-auth-token-env", ctx.launchTokenEnv] : []), ...(unattended ? ["--dangerously-bypass-approvals-and-sandbox"] : []), ...passthrough],
    unattended,
    ...warning,
  }, ctx);
}
