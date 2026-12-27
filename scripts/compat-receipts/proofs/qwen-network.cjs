const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// Qwen 0.29.8 public destinations, measured in the isolated ACP listing. Match the
// full fetch URL or [hostname, path] tuple, including any query, without logging it.
const GET_URL = 'ea9de84349838a8bc4821474431b68a32610a3e3e1bb43cc623aa496b2336aac';
const POST_DESTINATION = 'ec25f07b3e3e8fff045dec7e34bdab46a57e3b36a420677b1b7d14df18cf66f8';
const digest = value => createHash('sha256').update(value).digest('hex');
const tmp = process.env.TMPDIR;
const log = process.env.PROBE_NETWORK_LOG;
const keys = value => Object.keys(value).sort().join(',');

function peerSocket(target) {
  if (!tmp || !path.isAbsolute(tmp) || process.env.XDG_RUNTIME_DIR !== tmp) return false;
  if (typeof target !== 'string' && (!target || keys(target) !== 'path' || 'host' in target || 'port' in target)) return false;
  const file = typeof target === 'string' ? target : target.path;
  // resolvePeerSocketCandidates chooses this exact name with a private XDG runtime.
  // TMPDIR is canonicalized by the driver. Reject aliases, traversal and linked children.
  const parent = path.join(tmp, 'qwen-socks');
  if (file !== path.join(parent, process.pid + '.sock')) return false;
  for (let dir = parent; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!fs.lstatSync(dir).isDirectory()) return false;
  }
  return !fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
}

function classify(api, args) {
  const [target, options] = args;
  if (api === 'fetch' && args.length === 2 && typeof target === 'string' && keys(options) === 'headers,signal'
      && options.method === undefined && digest(target) === GET_URL) return 'startup-get';
  if (api === 'https.request' && args.length === 2 && typeof options === 'function'
      && keys(target) === 'agent,headers,hostname,method,path' && target.method === 'POST'
      && typeof target.hostname === 'string' && typeof target.path === 'string'
      && digest(JSON.stringify([target.hostname, target.path])) === POST_DESTINATION) return 'startup-post';
  if (api === 'net.connect' && args.length === 1 && peerSocket(target)) return 'peer-socket';
  return 'unknown';
}

const deny = api => (...args) => {
  let code = 'unknown';
  try { code = classify(api, args); } catch { /* Invalid inputs still record a denial. */ }
  fs.appendFileSync(log, 'blocked network attempt: ' + code + '\n');
  throw new Error('model-free receipt refuses network');
};
for (const [name, methods] of [['http', ['request','get']], ['https', ['request','get']], ['net', ['connect','createConnection']], ['tls', ['connect']], ['dgram', ['createSocket']]]) {
  const mod = require('node:' + name);
  for (const method of methods) mod[method] = deny(name + '.' + method);
}
require('node:net').Socket.prototype.connect = deny('socket.connect');
globalThis.fetch = deny('fetch');
require('node:module').syncBuiltinESMExports();
