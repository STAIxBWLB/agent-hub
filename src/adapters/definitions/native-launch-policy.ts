/** Launch admission flags shared by the native planners and runtime definitions. */
const hubSwitches = Object.freeze(["--unattended", "--safe", "--new"]);
export const CLAUDE_LAUNCH_POLICY = Object.freeze({ hubSwitches: hubSwitches, ownedFlags: Object.freeze(["--dangerously-load-development-channels", "--dangerously-skip-permissions"]), unattended: true, passthrough: true });
export const CODEX_LAUNCH_POLICY = Object.freeze({ hubSwitches: hubSwitches, ownedFlags: Object.freeze(["--remote", "--remote-auth-token-env", "--yolo", "--dangerously-bypass-approvals-and-sandbox"]), unattended: true, passthrough: true });
