import { claudeNativeLaunch } from "./native-cli-claude-launch.ts";
import { codexNativeLaunch } from "./native-cli-codex-launch.ts";
import type { LaunchContext, LaunchPlan } from "../registry-types.ts";

const launchers = { claude: claudeNativeLaunch, codex: codexNativeLaunch };

export function nativeWrapperLaunch(kind: keyof typeof launchers, context: LaunchContext): LaunchPlan {
  if (!Object.hasOwn(launchers, kind)) throw new Error("native launch definition unavailable");
  return launchers[kind](context);
}
