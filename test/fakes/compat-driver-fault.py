"""Test wrapper for the #1808 listing drivers (capabilities-acp.py and codex-listing.py): runs the driver unchanged after injecting one fault, named by argv[3].
Modes: refuse-outside (the outside control connection is refused), popen-fails (the sandbox tool cannot start), perm-then-gone (killpg probes raise PermissionError three times,
then ProcessLookupError), write-fails (the second write to the candidate raises OSError), outside-silent (the outside connection is never made), perm-always (killpg probes raise PermissionError throughout). Real group signals are never replaced."""
import importlib.util
import os
import socket
import subprocess
import sys

driver, config, mode = sys.argv[1], sys.argv[2], sys.argv[3]
spec = importlib.util.spec_from_file_location('driver', driver)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
if mode == 'refuse-outside':
    def refuse(*_a, **_k):
        raise ConnectionRefusedError()
    socket.create_connection = refuse
elif mode == 'popen-fails':
    def fail(*_a, **_k):
        raise OSError('cannot start')
    subprocess.Popen = fail
elif mode == 'write-fails':
    real_popen = subprocess.Popen

    class Stdin:
        def __init__(self, inner):
            self.inner, self.n = inner, 0

        def write(self, data):
            self.n += 1
            if self.n >= 2:
                raise BrokenPipeError()
            return self.inner.write(data)

        def __getattr__(self, name):
            return getattr(self.inner, name)

    def popen(*a, **k):
        p = real_popen(*a, **k)
        if p.stdin is not None:
            p.stdin = Stdin(p.stdin)
        return p
    subprocess.Popen = popen
elif mode == 'outside-silent':
    class Quiet:
        def close(self):
            pass
    socket.create_connection = lambda *_a, **_k: Quiet()
else:
    real = os.killpg
    calls = {'n': 0}

    def probe(group, number):
        if number != 0:
            return real(group, number)
        calls['n'] += 1
        if mode == 'perm-always' or calls['n'] <= 3:
            raise PermissionError()
        raise ProcessLookupError()
    os.killpg = probe
sys.argv = [driver, config]
raise SystemExit(module.main())
