// #1808: written from INSIDE the candidate process by `--require`, so a producer can tell that the candidate loaded its preloads. A native binary that ignores
// NODE_OPTIONS never writes it, and the listing-shape leg then reports not-run and never a pass. The line names only the process id.
require('node:fs').appendFileSync(process.env.PROBE_GUARD_MARKER, 'pid=' + process.pid + '\n');
