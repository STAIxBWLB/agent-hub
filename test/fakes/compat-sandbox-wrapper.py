#!/usr/bin/env python3
"""A stand-in for /usr/bin/sandbox-exec in the #1808 Codex producer tests: `-p <profile> <command...>`. Mode `open` (a copy named wrapper-open.py) runs the command with NO sandbox, so the launcher's connection
succeeds. Mode `refused` (wrapper-refused.py) runs it with no sandbox but aims the launcher at a closed port (ECONNREFUSED, which is not a permission refusal). It execs, so the pid and the inherited
report descriptor are the command's own, as with the real tool."""
import os
import sys

mode = os.path.basename(sys.argv[0]).split('.')[0].split('-')[-1]  # the copy's name carries the mode: the harness hands the driver no environment
rest = sys.argv[3:]
if mode == 'refused':
    at = next(i for i, arg in enumerate(rest) if arg.endswith('.py'))
    rest[at + 2] = '1'
os.execv(rest[0], rest)
