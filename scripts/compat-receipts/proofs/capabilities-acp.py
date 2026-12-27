"""#1808 listing-shape producer for the Kimi and Qwen capability listings.

It starts the candidate as an ACP agent with a fixture model, opens one session, sends no prompt, waits for the
`available_commands_update` of that session and compares its shape with the shape the C0 receipt recorded
(docs/verification/2026-10-30-445-capability-probes.md, legs 1a and 1b). It reports fixed causes and bounded counts only:
never listing text, paths or environment values. Importing this file runs nothing.

What a pass means: the exact agent name and the candidate version were reported, the update has the recorded fields, no entry has a field,
source or prefix the record does not know, the recorded builtins precede everything else in the recorded order, exactly one fixture skill is classified as a
skill, the denial log matches the startup profile, the process group is gone, and a preload ran INSIDE the candidate process (its marker names the candidate's pid).
Without that marker the result is never a pass.
"""
import json
import os
import pathlib
import re
import selectors
import signal
import stat
import subprocess
import sys
import time

# Mode `handshake` (kimi-acp): the same start, marker, network-log, artifact and cleanup rules, but the listing is neither waited for nor compared. After `initialize` and
# `session/new` it checks `agentCapabilities.loadSession` true (the one capability the hub reads, acp.ts), the exact agent name and version and a session id.
KIMI_BUILTINS = ['compact', 'status', 'usage', 'mcp', 'tasks', 'help']
KIMI_FIXTURE = 'skill:probe-fixture'
QWEN_FIXTURE = 'probe-fixture'
QWEN_BUILTIN_SAMPLE = ['status', 'config', 'export']
QWEN_SKILL_SAMPLE = ['review', 'simplify', 'batch']
QWEN_SOURCES = {'builtin-command', 'bundled-skill', 'skill-dir-command'}
QWEN_META_KEYS = {'source', 'sourceLabel', 'supportedModes', 'subcommands', 'modelInvocable', 'argumentHint', 'altNames', 'isSkill'}
BARE = re.compile(r'^[a-z0-9][a-z0-9._-]{0,63}$')
MAX_ENTRIES = 256
MAX_TEXT = 1024


def is_response(message, expected):
    """A response to a request we sent: the expected id as a JSON integer (never true or 1.0), no `method`, exactly one of result or error."""
    identifier = message.get('id')
    return 'method' not in message and type(identifier) is int and identifier == expected and ('result' in message) != ('error' in message)


class Mismatch(Exception):
    """A difference from the recorded shape. The code is one of a fixed set, never listing text."""


def text(value):
    return isinstance(value, str) and len(value) <= MAX_TEXT


def check(condition, code):
    if not condition:
        raise Mismatch(code)


def compare_kimi(commands):
    names = []
    for entry in commands:
        check(isinstance(entry, dict) and set(entry) <= {'name', 'description', 'input'}, 'entry-keys')
        check(text(entry.get('name')) and text(entry.get('description')), 'entry-text')
        if 'input' in entry:
            check(isinstance(entry['input'], dict) and set(entry['input']) <= {'hint'}, 'entry-input')
        names.append(entry['name'])
    check(len(set(names)) == len(names), 'duplicate')
    check(names[:len(KIMI_BUILTINS)] == KIMI_BUILTINS, 'builtins-order')
    skills = [name for name in names if name.startswith('skill:')]
    check(skills == [KIMI_FIXTURE], 'skill-prefix')
    for name in names[len(KIMI_BUILTINS):]:
        check(name == KIMI_FIXTURE or BARE.match(name) is not None, 'name-form')
    return {'builtins': len(KIMI_BUILTINS), 'skills': 1, 'extras': len(names) - len(KIMI_BUILTINS) - 1}


def compare_qwen(update, commands):
    check(set(update) <= {'sessionUpdate', 'availableCommands', '_meta'} and 'sessionUpdate' in update and 'availableCommands' in update, 'update-keys')
    if '_meta' in update:
        check(isinstance(update['_meta'], dict), 'update-meta')
    by_name = {}
    for entry in commands:
        check(isinstance(entry, dict) and set(entry) <= {'name', 'description', 'input', '_meta'}, 'entry-keys')
        check(text(entry.get('name')) and text(entry.get('description')) and 'name' in entry, 'entry-text')
        meta = entry.get('_meta')
        check(isinstance(meta, dict) and set(meta) <= QWEN_META_KEYS, 'meta-keys')
        check('isSkill' not in meta or isinstance(meta['isSkill'], bool), 'meta-keys')
        check(meta.get('source') in QWEN_SOURCES, 'unknown-source')
        modes = meta.get('supportedModes')
        check(isinstance(modes, list) and 'acp' in modes, 'modes')
        check(entry['name'] not in by_name, 'duplicate')
        by_name[entry['name']] = meta['source']
    for name in QWEN_BUILTIN_SAMPLE:
        check(by_name.get(name) == 'builtin-command', 'builtin-sample')
    for name in QWEN_SKILL_SAMPLE:
        check(by_name.get(name) == 'bundled-skill', 'skill-sample')
    user = [name for name, source in by_name.items() if source == 'skill-dir-command']
    check(user == [QWEN_FIXTURE], 'fixture-skill')
    skills = [name for name, source in by_name.items() if source != 'builtin-command']
    return {'builtins': len(by_name) - len(skills), 'skills': len(skills), 'extras': 0}


def open_regular(path, limit):
    """Open once without following links; return (size, bytes) of a regular file within the limit, or None when absent. Anything else raises Mismatch."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError:
        raise Mismatch('unreadable')
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise Mismatch('unreadable')
        return os.read(fd, limit + 1) if info.st_size else b''
    except OSError:
        raise Mismatch('unreadable')
    finally:
        os.close(fd)


# Only these denied calls were observed on the verified 0.29.8 control (#2466).
QWEN_STARTUP = sorted([b'blocked network attempt: startup-get\n'] * 2
                      + [b'blocked network attempt: startup-post\n'] * 4
                      + [b'blocked network attempt: peer-socket\n'])


def network_attempts(path, kind):
    """Return the unaccounted-attempt sentinel and the number of verified startup denials."""
    try:
        data = open_regular(path, 1048576)
    except Mismatch:
        return -1, 0
    if kind == 'qwen':
        if data and len(data) == sum(map(len, QWEN_STARTUP)) and sorted(data.splitlines(keepends=True)) == QWEN_STARTUP:
            return 0, len(QWEN_STARTUP)
        return -1, 0
    return (0 if not data else -1), 0


def read_regular(path, limit, line):
    try:
        data = open_regular(path, limit)
    except Mismatch:
        return False
    return data is not None and line in data.decode('utf-8', 'replace').splitlines()


def run_listing(config):
    root = pathlib.Path(config['root'])
    marker = pathlib.Path(config['marker'])
    network = pathlib.Path(config['network'])
    kind = config['kind']
    result = {'schemaVersion': 1, 'kind': kind, 'version': config['version'], 'promptsSent': 0, 'status': 'fail', 'cause': 'proof-failed',
              'marker': False, 'networkAttempts': -1, 'groupGone': False, 'survivor': False, 'shape': 'none', 'counts': {}}
    maximum = min(config['maxBytes'], 1048576)
    p = None
    sel = selectors.DefaultSelector()
    buffer, total = b'', 0
    interrupted = False

    def interrupt(_number, _frame):
        nonlocal interrupted
        interrupted = True
        raise InterruptedError('producer interrupted')

    previous = {number: signal.signal(number, interrupt) for number in [signal.SIGTERM, signal.SIGINT]}

    def messages(deadline):
        """Yield one decoded JSON-RPC message at a time. Anything that is not one is a mismatch: this stream carries protocol only."""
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
                if not isinstance(value, dict) or value.get('jsonrpc') != '2.0':
                    raise Mismatch('malformed')
                yield value
            if time.monotonic() > deadline:
                raise TimeoutError('deadline')
            for key, _ in sel.select(.1):
                data = os.read(key.fileobj.fileno(), 16384)
                if not data:
                    sel.unregister(key.fileobj)
                    continue
                total += len(data)
                if total > maximum:
                    raise Mismatch('oversized')
                if key.data == 'out':
                    buffer += data
            if p.poll() is not None and not sel.get_map():
                raise Mismatch('exited')

    try:
        if marker.exists() or network.exists():
            raise Mismatch('stale-state')
        env = dict(config['env'])
        cwd = pathlib.Path(config['cwd'])
        p = subprocess.Popen(config['argv'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd, env=env, start_new_session=True)
        sel.register(p.stdout, selectors.EVENT_READ, 'out')
        sel.register(p.stderr, selectors.EVENT_READ, 'err')
        limit = time.monotonic() + config['rpcSeconds']

        def send(identifier, method, params):
            p.stdin.write((json.dumps({'jsonrpc': '2.0', 'id': identifier, 'method': method, 'params': params}) + '\n').encode())
            p.stdin.flush()

        held, sid, listing = [], None, None
        send(1, 'initialize', {'protocolVersion': 1, 'clientCapabilities': {'fs': {'readTextFile': False, 'writeTextFile': False}, 'terminal': False}})
        stage = 'initialize'
        for message in messages(limit):
            if message.get('method') == 'session/update':
                params = message.get('params')
                if isinstance(params, dict) and isinstance(params.get('update'), dict) and params['update'].get('sessionUpdate') == 'available_commands_update':
                    held.append(params)
            elif not is_response(message, 1 if stage == 'initialize' else 2):
                pass  # a server request (it has a method), a response to an id we never sent or not exactly one of result and error: never answered and never counted
            elif message.get('id') == 1 and stage == 'initialize':
                check('error' not in message and isinstance(message.get('result'), dict), 'initialize')
                info = message['result'].get('agentInfo')
                check(isinstance(info, dict), 'identity')
                if config.get('mode') == 'handshake':
                    capabilities = message['result'].get('agentCapabilities')
                    check(isinstance(capabilities, dict) and capabilities.get('loadSession') is True, 'capabilities')
                check(info.get('name') == config['agentName'] and info.get('version') == config['version'], 'identity')
                if kind == 'qwen':
                    check(info.get('title') == 'Qwen Code', 'identity')
                stage = 'session'
                send(2, 'session/new', {'cwd': str(cwd), 'mcpServers': []})
            elif message.get('id') == 2 and stage == 'session':
                check('error' not in message and isinstance(message.get('result'), dict), 'session')
                sid = message['result'].get('sessionId')
                check(isinstance(sid, str) and 0 < len(sid) <= 256, 'session')
                stage = 'listing'
                if config.get('mode') == 'handshake':
                    listing = {'update': None}
                    break
            # The update of OUR session may arrive before or after the answer that names it. A list for another session is never taken.
            if stage == 'listing':
                mine = [params for params in held if params.get('sessionId') == sid]
                if mine:
                    listing = mine[0]
                    break
        if config.get('mode') == 'handshake':
            result['counts'] = {}
        else:
            update = listing['update']
            commands = update.get('availableCommands')
            check(isinstance(commands, list) and 0 < len(commands) <= MAX_ENTRIES, 'count')
            if kind == 'kimi':
                check(set(update) == {'sessionUpdate', 'availableCommands'}, 'update-keys')
                result['counts'] = compare_kimi(commands)
            else:
                result['counts'] = compare_qwen(update, commands)
        result['status'], result['cause'], result['shape'] = 'pass', 'ok', 'match'
    except TimeoutError:
        result['cause'], result['shape'] = 'timeout', 'late-or-missing'
    except Mismatch as error:
        result['cause'], result['shape'] = 'proof-failed', str(error)
    except InterruptedError:
        result['cause'], result['shape'] = 'cancelled', 'interrupted'
    except Exception:
        result['cause'], result['shape'] = 'proof-failed', 'protocol'
    finally:
        for number in previous:
            signal.signal(number, signal.SIG_IGN)
        if p is None:
            result['groupGone'] = True
        else:
            # Containment rule (the stop of qwen-acp.py): the group is signalled only while the leader is still unreaped (poll() is None) and still leads
            # its group. After the leader is reaped only signal 0 probes are sent, so a reused group id is never signalled. A member that outlives its
            # leader is reported (groupGone false, cleanup) and left to the disposable runner; the runner's own stop also records and stops what the
            # driver started, when the process table can be read.
            group = p.pid

            def owns_group():
                try:
                    return p.poll() is None and os.getpgid(group) == group
                except (ProcessLookupError, PermissionError):
                    return False

            def send(number):
                try:
                    os.killpg(group, number)
                except (ProcessLookupError, PermissionError):
                    pass

            if owns_group():
                send(signal.SIGTERM)
            try:
                p.wait(timeout=3)
            except subprocess.TimeoutExpired:
                result['survivor'] = True
                if owns_group():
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
                        result['groupGone'] = True
                        break
                    except PermissionError:
                        pass  # not shown gone yet: keep probing to the bound, never signal
                    time.sleep(.1)
                if not result['groupGone']:
                    result['survivor'] = True  # a member outlived its leader: reported, never signalled
            # A leader that never exited, or a group that is still there, is not a stop: the leg fails with cleanup, never a pass.
        result['marker'] = p is not None and read_regular(marker, 4096, 'pid=%d' % p.pid)
        result['networkAttempts'], result['startupDenials'] = network_attempts(network, kind)
        sel.close()
        for number, handler in previous.items():
            signal.signal(number, handler)
    # A candidate that cannot be shown to have loaded the guard is never a pass, and never a failure of the candidate either: the run proved nothing.
    if not result['marker'] and result['cause'] != 'cancelled':
        result['status'], result['cause'] = 'not-run', 'input'
    elif result['status'] == 'pass' and (result['networkAttempts'] != 0 or not result['groupGone'] or result.get('survivor')):
        result['status'], result['cause'] = 'fail', 'cleanup' if (result.get('survivor') or not result['groupGone']) else 'proof-failed'
    elif result['status'] != 'pass' and result['cause'] != 'cancelled':
        result['status'] = 'fail'
    if result['status'] == 'fail' and (not result['groupGone'] or result.get('survivor')):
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
