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
sys.argv = [driver, config]
try:
    module.main()
finally:
    with open(record, 'w') as out:
        json.dump(calls, out)
