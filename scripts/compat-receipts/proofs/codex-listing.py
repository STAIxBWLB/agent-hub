"""#1808 producer for the Codex app-server legs: the `skills/list` listing shape (mode `listing`, the default) and the `initialize` handshake (mode `handshake`).

The candidate (`codex app-server`, stdio) runs under the macOS seatbelt sandbox with every network operation denied, loopback included. A launcher
(codex-sandbox-launcher.py) runs in the same process that becomes the candidate: it tries a connection to this driver's loopback listener, reports the
outcome on a pipe only this driver reads, closes the pipe and execs the candidate. So the control is made by the candidate's own process under the same profile.

A leg can pass only when, in this run: the same listener accepted a connection from this driver (outside the sandbox), the launcher's attempt failed with
EPERM (a permission refusal; refused, timeout or any other error proves nothing), the listener received nothing from the launcher, and the launcher's pid is the
candidate's pid. Otherwise the leg is not-run. Then `initialize`, the `initialized` notification and `skills/list` are sent (no thread, no turn) and the answer is
compared with what the C0 receipt recorded (docs/verification/2026-10-30-445-capability-probes.md, leg 2). Output carries fixed codes and counts only.
The sandbox does not log denied network attempts, so only the launcher's own attempt is evidence. Mode `handshake` stops after the `initialize` answer: it sends no `initialized`
notification and no `skills/list`, and compares only that the answer is a result carrying a `userAgent` whose version is the exact candidate version. Importing this file runs nothing.
"""
import json
import os
import pathlib
import re
import selectors
import signal
import socket
import subprocess
import sys
import time


SCOPES = {'user', 'repo', 'system', 'admin'}
SKILL_KEYS = {'name', 'description', 'path', 'scope', 'enabled', 'pluginId', 'interface', 'shortDescription', 'dependencies'}
ENTRY_KEYS = {'cwd', 'errors', 'skills'}
FIXTURE = 'probe-fixture'
MAX_SKILLS = 64
MAX_TEXT = 4096
AGENT = re.compile(r'^[^/\s]+/(\d+\.\d+\.\d+(?:-[\w.]+)?)')


class Mismatch(Exception):
    """A difference from the recorded shape. The code is one of a fixed set, never listing text."""


class NotRun(Exception):
    """The run proved nothing about the candidate (no sandbox, no control, no first answer)."""


def check(condition, code):
    if not condition:
        raise Mismatch(code)


def text(value):
    return isinstance(value, str) and len(value) <= MAX_TEXT


def compare_skills(result, codex_home, cwd):
    check(isinstance(result, dict) and set(result) == {'data'} and isinstance(result['data'], list), 'result-keys')
    check(len(result['data']) == 1, 'entries')
    entry = result['data'][0]
    check(isinstance(entry, dict) and set(entry) == ENTRY_KEYS, 'entry-keys')
    check(text(entry['cwd']) and entry['errors'] == [], 'entry-errors')
    check(os.path.realpath(entry['cwd']) == os.path.realpath(cwd), 'entry-cwd')
    skills = entry['skills']
    check(isinstance(skills, list) and 0 < len(skills) <= MAX_SKILLS, 'count')
    users, names = [], set()
    for skill in skills:
        check(isinstance(skill, dict) and set(skill) <= SKILL_KEYS and {'name', 'description', 'path', 'scope', 'enabled'} <= set(skill), 'skill-keys')
        check(text(skill['name']) and text(skill['description']) and text(skill['path']), 'skill-text')
        check(skill['scope'] in SCOPES and isinstance(skill['enabled'], bool), 'skill-fields')
        check(skill['name'] not in names, 'duplicate')
        names.add(skill['name'])
        if skill['scope'] == 'user':
            users.append(skill)
    check(len(users) == 1 and users[0]['name'] == FIXTURE, 'fixture-skill')
    check(os.path.realpath(users[0]['path']) == os.path.realpath(os.path.join(codex_home, 'skills', FIXTURE, 'SKILL.md')), 'fixture-path')
    return {'skills': len(skills), 'user': 1, 'system': sum(1 for s in skills if s['scope'] == 'system')}


def run_listing(config):
    kind = 'codex'
    result = {'schemaVersion': 1, 'kind': kind, 'version': config['version'], 'promptsSent': 0, 'status': 'not-run', 'cause': 'input',
              'control': {'outside': False, 'launcher': 'none', 'inbound': -1, 'pid': False}, 'groupGone': False, 'survivor': False, 'shape': 'none', 'counts': {}}
    maximum = min(config['maxBytes'], 1048576)
    p, listener = None, None
    sel = selectors.DefaultSelector()
    buffer, total = b'', 0
    interrupted = False
    report_read = report_write = None
    state = {'answered': False, 'controlled': False}

    def interrupt(_number, _frame):
        nonlocal interrupted
        interrupted = True
        raise InterruptedError('producer interrupted')

    previous = {number: signal.signal(number, interrupt) for number in [signal.SIGTERM, signal.SIGINT]}

    def messages(deadline):
        nonlocal buffer, total
        while True:
            while b'\n' in buffer:
                line, buffer = buffer.split(b'\n', 1)
                if not line.strip():
                    continue
                try:
                    value = json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    raise Mismatch('malformed')
                if not isinstance(value, dict):
                    raise Mismatch('malformed')
                yield value
            if time.monotonic() > deadline:
                raise TimeoutError('deadline')
            for key, _ in sel.select(.1):
                try:
                    data = os.read(key.fileobj.fileno(), 16384)
                except OSError:
                    data = b''
                if not data:
                    sel.unregister(key.fileobj)
                    continue
                total += len(data)
                if total > maximum:
                    raise Mismatch('oversized')
                if key.data == 'out':
                    buffer += data
            if p.poll() is not None and not sel.get_map():
                if b'\n' in buffer:
                    continue  # complete lines that arrived before the exit are parsed first
                # Only an exit before the first answer proves nothing; after a valid answer it is a failure of the candidate.
                if state['answered']:
                    raise Mismatch('exited')
                raise NotRun('exited')

    try:
        sandbox = config['sandboxExec']
        if not os.path.exists(sandbox):
            result['cause'] = 'platform'
            raise NotRun('no-sandbox')
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(('127.0.0.1', 0))
        listener.listen(8)
        listener.setblocking(False)
        port = listener.getsockname()[1]
        # Control, outside the sandbox: this very listener must accept a connection, or a refusal later would prove nothing.
        outside = socket.create_connection(('127.0.0.1', listener.getsockname()[1]), timeout=2)
        sel_l = selectors.DefaultSelector()
        sel_l.register(listener, selectors.EVENT_READ)
        accepted = 0
        if sel_l.select(2):
            listener.accept()[0].close()
            accepted += 1
        outside.close()
        result['control']['outside'] = accepted == 1
        report_read, report_write = os.pipe()
        env = dict(config['env'])
        cwd = pathlib.Path(config['cwd'])
        argv = [sandbox, '-p', config['profile'], config['python'], '-I', config['launcher'], str(report_write), str(port)] + config['argv']
        p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd, env=env, start_new_session=True, pass_fds=(report_write,))
        os.close(report_write)
        report_write = None
        sel.register(p.stdout, selectors.EVENT_READ, 'out')
        sel.register(p.stderr, selectors.EVENT_READ, 'err')
        limit = time.monotonic() + config['rpcSeconds']
        # The report arrives once the launcher has tried and closed its end; EOF with no line means it never ran.
        raw = b''
        deadline = time.monotonic() + min(8, config['rpcSeconds'])
        rsel = selectors.DefaultSelector()
        rsel.register(report_read, selectors.EVENT_READ)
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
        # What the listener received after the launcher's attempt.
        inbound = 0
        while sel_l.select(.2):
            try:
                listener.accept()[0].close()
                inbound += 1
            except BlockingIOError:
                break
        result['control']['inbound'] = inbound
        if isinstance(report, dict):
            result['control']['launcher'] = report.get('errno') if report.get('errno') in ('EPERM', 'ECONNREFUSED', 'connected', 'timeout') else 'other'
            result['control']['pid'] = report.get('pid') == p.pid
        if not (result['control']['outside'] and result['control']['launcher'] == 'EPERM' and inbound == 0 and result['control']['pid']):
            raise NotRun('control')
        state['controlled'] = True

        def send(identifier, method, params=None, notification=False):
            body = {'jsonrpc': '2.0', 'method': method}
            if params is not None:
                body['params'] = params
            if not notification:
                body['id'] = identifier
            try:
                p.stdin.write((json.dumps(body) + '\n').encode())
                p.stdin.flush()
            except OSError:
                if state['answered']:
                    raise Mismatch('exited')
                raise NotRun('exited')  # the candidate left before its first answer: nothing was learned about it

        send(1, 'initialize', {'clientInfo': {'name': 'ahub-compat-receipt', 'title': None, 'version': '0'}})
        stage, listing = 'initialize', None
        for message in messages(limit):
            # Only a RESPONSE to a request we sent counts: no `method`, the id we are waiting for at this stage, and exactly one of result or error. A notification, a server request
            # (id plus method, never answered here) and a response to an id we never sent are ignored and prove nothing about the candidate.
            expected = 1 if stage == 'initialize' else 2
            if 'method' in message or type(message.get('id')) is not int or message.get('id') != expected or ('result' in message) == ('error' in message):
                continue
            state['answered'] = True
            if message.get('id') == 1 and stage == 'initialize':
                check('error' not in message and isinstance(message.get('result'), dict), 'initialize')
                agent = message['result'].get('userAgent')
                match = AGENT.match(agent) if isinstance(agent, str) and len(agent) <= 512 else None
                check(match is not None and match.group(1) == config['version'], 'identity')
                if config.get('mode') == 'handshake':
                    listing = {}
                    break
                send(None, 'initialized', notification=True)
                send(2, 'skills/list', {'cwds': [str(cwd)], 'forceReload': True})
                stage = 'listing'
            elif message.get('id') == 2 and stage == 'listing':
                check('error' not in message, 'listing-error')
                listing = message.get('result')
                break
        result['counts'] = {} if config.get('mode') == 'handshake' else compare_skills(listing, config['codexHome'], config['cwd'])
        result['status'], result['cause'], result['shape'] = 'pass', 'ok', 'match'
    except NotRun:
        if result['cause'] != 'platform':
            result['cause'] = 'input'
        result['status'] = 'not-run'
    except TimeoutError:
        if state['controlled']:
            result['status'], result['cause'], result['shape'] = 'fail', 'timeout', 'late-or-missing'
        else:
            result['status'], result['cause'] = 'not-run', 'input'  # a timeout before the control is proved says nothing about the candidate
    except Mismatch as error:
        result['status'], result['cause'], result['shape'] = 'fail', 'proof-failed', str(error)
    except InterruptedError:
        result['status'], result['cause'], result['shape'] = 'fail', 'cancelled', 'interrupted'
    except Exception:
        if state['controlled']:
            result['status'], result['cause'], result['shape'] = 'fail', 'proof-failed', 'protocol'
        else:
            # Any error before the control is proved (bind, connect, accept, pipe, start, report) says nothing about the candidate.
            result['status'], result['cause'] = 'not-run', 'input'
    finally:
        for number in previous:
            signal.signal(number, signal.SIG_IGN)
        for fd in (report_read, report_write):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        if listener is not None:
            listener.close()
        if p is None:
            result['groupGone'] = True
        else:
            # The stop of capabilities-acp.py: the group is signalled only while the leader is unreaped and still leads it; afterwards only signal 0 probes.
            group = p.pid

            def owns_group():
                try:
                    return p.poll() is None and os.getpgid(group) == group
                except (ProcessLookupError, PermissionError):
                    return False

            def send_group(number):
                try:
                    os.killpg(group, number)
                except (ProcessLookupError, PermissionError):
                    pass

            if owns_group():
                send_group(signal.SIGTERM)
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                result['survivor'] = True
                if owns_group():
                    send_group(signal.SIGKILL)
                try:
                    p.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass
            if p.returncode is not None:
                for _ in range(30):
                    try:
                        os.killpg(group, 0)
                    except ProcessLookupError:
                        result['groupGone'] = True
                        break
                    except PermissionError:
                        pass  # not shown gone yet: keep probing to the bound, never signal
                    time.sleep(.1)
                if not result['groupGone']:
                    result['survivor'] = True
        sel.close()
        for number, handler in previous.items():
            signal.signal(number, handler)
    # A cleanup problem is never a pass, whatever else was observed.
    if result['status'] == 'pass' and (not result['groupGone'] or result['survivor']):
        result['status'], result['cause'] = 'fail', 'cleanup'
    elif result['status'] == 'fail' and result['cause'] != 'cancelled' and (not result['groupGone'] or result['survivor']):
        result['cause'] = 'cleanup'
    fd = os.open(config['output'], os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as output:
        json.dump(result, output)
    return result


def main():
    config = json.loads(pathlib.Path(sys.argv[1]).read_text())
    result = run_listing(config)
    print(json.dumps({'status': result['status'], 'cause': result['cause']}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
