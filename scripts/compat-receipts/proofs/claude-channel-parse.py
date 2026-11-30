"""#1808 producer for the `claude-channel` leg `channel-flag-parse`: does the installed Claude Code parser still accept the launcher's development-channel flag?

The candidate is started three times with no account, stdin closed and no prompt, under the macOS seatbelt with every network operation denied (the launcher of
codex-sandbox-launcher.py makes the same-process control for EVERY run: a loopback connection must fail with EPERM and the listener must receive nothing). Each run uses new random
option names that cannot be a prefix or a substring of one another or of the channel flag:
  (i)   two different invalid options A then B: the error must name A and not B (the control shows the parser reports the FIRST unknown option and not all of them);
  (ii)  one invalid option C: the error must name C;
  (iii) the channel flag with the launcher's own value, then one invalid option D: the error must name D and not the channel flag.
Each run must exit nonzero by itself. Options are compared as whole tokens only (`--` then letters, digits and dashes); no other error text is compared, kept or written.
Only run (iii) can fail the leg, and only when (i) and (ii) passed and its error names the channel flag. Everything else unexpected is not-run: a zero exit, a session
start (the candidate is still running at the bound), a timeout, neither option named, output over the bound, a failed control. A cleanup problem is never a pass.
No real Claude parse error is recorded, so a real candidate may always come back not-run; the check is not tuned to pass. Output carries fixed codes only. Importing this file runs nothing.
"""
import json
import os
import pathlib
import re
import secrets
import selectors
import signal
import socket
import subprocess
import sys
import time

TOKEN = re.compile(r'(?<![A-Za-z0-9-])--[A-Za-z0-9][A-Za-z0-9-]*')


class NotRun(Exception):
    """The run proved nothing about the candidate."""


def tokens(data):
    return set(TOKEN.findall(data.decode('utf-8', 'replace')))


def fresh_names(flag, count):
    names = []
    while len(names) < count:
        name = '--zq' + secrets.token_hex(6)
        others = names + [flag]
        if all(name not in other and other not in name for other in others):
            names.append(name)
    return names


def one_run(config, args, maximum):
    """Run the candidate once under the sandbox. Returns (outcome, exit code, token set). The outcome is one fixed code."""
    sandbox = config['sandboxExec']
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    report_read = report_write = p = None
    sel = selectors.DefaultSelector()
    outcome, code, found, survivor, gone = 'ok', None, set(), False, False
    try:
        listener.bind(('127.0.0.1', 0))
        listener.listen(8)
        listener.setblocking(False)
        port = listener.getsockname()[1]
        outside = socket.create_connection(('127.0.0.1', port), timeout=2)
        lsel = selectors.DefaultSelector()
        lsel.register(listener, selectors.EVENT_READ)
        accepted = 0
        if lsel.select(2):
            listener.accept()[0].close()
            accepted += 1
        outside.close()
        report_read, report_write = os.pipe()
        argv = [sandbox, '-p', config['profile'], config['python'], '-I', config['launcher'], str(report_write), str(port)] + config['argv'] + args
        p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=config['cwd'], env=dict(config['env']), start_new_session=True, pass_fds=(report_write,))
        os.close(report_write)
        report_write = None
        raw = b''
        rsel = selectors.DefaultSelector()
        rsel.register(report_read, selectors.EVENT_READ)
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline and b'\n' not in raw:
            if not rsel.select(.2):
                if p.poll() is not None:
                    break
                continue
            chunk = os.read(report_read, 1024)
            if not chunk:
                break
            raw += chunk
        try:
            report = json.loads(raw.split(b'\n')[0]) if raw else None
        except ValueError:
            report = None
        inbound = 0
        while lsel.select(.2):
            try:
                listener.accept()[0].close()
                inbound += 1
            except BlockingIOError:
                break
        if not (accepted == 1 and isinstance(report, dict) and report.get('errno') == 'EPERM' and report.get('pid') == p.pid and inbound == 0):
            outcome = 'control'
        else:
            sel.register(p.stdout, selectors.EVENT_READ)
            sel.register(p.stderr, selectors.EVENT_READ)
            data, total = b'', 0
            limit = time.monotonic() + config['runSeconds']
            while sel.get_map():
                if time.monotonic() > limit:
                    outcome = 'timeout'
                    break
                for key, _ in sel.select(.1):
                    try:
                        chunk = os.read(key.fileobj.fileno(), 16384)
                    except OSError:
                        chunk = b''
                    if not chunk:
                        sel.unregister(key.fileobj)
                        continue
                    total += len(chunk)
                    if total > maximum:
                        outcome = 'oversized'
                        break
                    data += chunk
                if outcome != 'ok':
                    break
            if outcome == 'ok':
                try:
                    code = p.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    outcome = 'timeout'  # closed its output but kept running: a session or a hang, never a parse error
            if outcome == 'ok':
                found = tokens(data)
                if code == 0:
                    outcome = 'zero-exit'
    except Exception:
        outcome = 'control' if outcome == 'ok' else outcome
    finally:
        for fd in (report_read, report_write):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        listener.close()
        sel.close()
        if p is None:
            gone = True
        else:
            group = p.pid

            def owns():
                try:
                    return p.poll() is None and os.getpgid(group) == group
                except (ProcessLookupError, PermissionError):
                    return False

            def send(number):
                try:
                    os.killpg(group, number)
                except (ProcessLookupError, PermissionError):
                    pass

            if owns():
                send(signal.SIGTERM)
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                survivor = True
                if owns():
                    send(signal.SIGKILL)
                try:
                    p.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass
            if p.returncode is not None:
                for _ in range(30):
                    try:
                        os.killpg(group, 0)
                    except ProcessLookupError:
                        gone = True
                        break
                    except PermissionError:
                        pass
                    time.sleep(.1)
                if not gone:
                    survivor = True
    return outcome, code, found, gone, survivor


def run_all(config):
    flag, value = config['channelFlag'], config['channelValue']
    maximum = min(config['maxBytes'], 65536)
    result = {'schemaVersion': 1, 'kind': 'claude-channel', 'version': config['version'], 'promptsSent': 0, 'status': 'not-run', 'cause': 'input',
              'runs': {'first-only': 'not-run', 'single': 'not-run', 'channel': 'not-run'}, 'groupGone': True, 'survivor': False}
    previous = {number: signal.signal(number, signal.SIG_IGN) for number in [signal.SIGTERM, signal.SIGINT]}
    interrupted = []

    def interrupt(_number, _frame):
        interrupted.append(True)
        raise InterruptedError('producer interrupted')

    for number in previous:
        signal.signal(number, interrupt)
    try:
        if not os.path.exists(config['sandboxExec']):
            result['cause'] = 'platform'
            raise NotRun('no-sandbox')
        a, b, c, d = fresh_names(flag, 4)
        plan = [('first-only', [a, b]), ('single', [c]), ('channel', [flag, value, d])]
        wanted = {'first-only': a, 'single': c, 'channel': d}
        for name, args in plan:
            outcome, code, found, gone, survivor = one_run(config, args, maximum)
            if not gone:
                result['groupGone'] = False
            if survivor:
                result['survivor'] = True
            if outcome != 'ok':
                result['runs'][name] = outcome
                raise NotRun(outcome)
            first = wanted[name]
            if name == 'first-only':
                good = first in found and b not in found
            elif name == 'single':
                good = first in found
            else:
                good = first in found and flag not in found
            if name == 'channel' and flag in found:
                if result['runs']['first-only'] == 'pass' and result['runs']['single'] == 'pass':
                    result['runs'][name] = 'names-flag'
                    result['status'], result['cause'] = 'fail', 'proof-failed'
                    return result
                result['runs'][name] = 'names-flag'
                raise NotRun('controls')
            if not good:
                result['runs'][name] = 'unexpected'
                raise NotRun('unexpected')
            result['runs'][name] = 'pass'
        result['status'], result['cause'] = 'pass', 'ok'
    except NotRun:
        result['status'] = 'not-run'
        if result['cause'] != 'platform':
            result['cause'] = 'input'
    except InterruptedError:
        result['status'], result['cause'] = 'fail', 'cancelled'
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)
    return result


def main():
    config = json.loads(pathlib.Path(sys.argv[1]).read_text())
    result = run_all(config)
    # A cleanup problem is never a pass, and never hides behind another failure.
    if result['cause'] != 'cancelled' and (not result['groupGone'] or result['survivor']):
        result['status'], result['cause'] = 'fail', 'cleanup'
    fd = os.open(config['output'], os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as output:
        json.dump(result, output)
    print(json.dumps({'status': result['status'], 'cause': result['cause']}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
