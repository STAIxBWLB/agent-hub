// Root-review control only. No native agent, provider, account or model is started here.
import { verifyInteractiveHelper } from "./tmux-session.ts";
const result = await verifyInteractiveHelper();
const passed = result.ready === true && result.normalExit === true && result.closedMarker === true;
console.log(JSON.stringify({ ...result, passed, agyStarted: false, cleanupConfirmed: true }));
if (!passed) process.exitCode = 1;
