"""Test wrapper for the #1808 listing driver: runs it unchanged but records every os.killpg call, and whether the leader had been reaped at that moment."""
import importlib.util
import json
import os
import sys

driver, config, record = sys.argv[1], sys.argv[2], sys.argv[3]
spec = importlib.util.spec_from_file_location('capabilities_acp', driver)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
calls = []
real = os.killpg


def recording(group, number):
    try:
        os.getpgid(group)  # a reaped leader's pid no longer exists, whatever members keep the group id alive
        reaped = False
    except ProcessLookupError:
        reaped = True
    calls.append({'signal': int(number), 'reapedBefore': reaped})
    return real(group, number)


os.killpg = recording
if os.environ.get('RECORD_PAUSE_AFTER_COMPARE'):
    # Let a leader that exits by itself be gone before the stop starts, so the case is not a race.
    import time
    for name in ('compare_kimi', 'compare_qwen'):
        inner = getattr(module, name)
        setattr(module, name, (lambda inner: lambda *a: (time.sleep(.6), inner(*a))[1])(inner))
sys.argv = [driver, config]
try:
    module.main()
finally:
    with open(record, 'w') as out:
        json.dump(calls, out)
