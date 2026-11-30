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
if mode == 'hang':
    # The sandbox tool starts but the launcher never runs: no report ever arrives. It ends by itself.
    import time
    time.sleep(20)
    raise SystemExit(0)
if mode == 'leak':
    # The real sandbox runs the command (EPERM for the launcher), but something else reaches the listener first: the listener must then count a connection.
    import socket
    at = next(i for i, arg in enumerate(rest) if arg.endswith('.py'))
    socket.create_connection(('127.0.0.1', int(rest[at + 2])), timeout=2).close()
    os.execv('/usr/bin/sandbox-exec', ['/usr/bin/sandbox-exec'] + sys.argv[1:])
if mode == 'fork':
    # Runs the REAL sandbox as a child: the connection is refused with EPERM, but the launcher's pid is then not the process the producer started.
    import subprocess
    at = next(i for i, arg in enumerate(rest) if arg.endswith('.py'))
    raise SystemExit(subprocess.call(['/usr/bin/sandbox-exec'] + sys.argv[1:], pass_fds=(int(rest[at + 1]),)))
os.execv(rest[0], rest)
