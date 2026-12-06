import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBase64url, randomBytes } from "../src/rooms/crypto.ts";
import { RoomPolicy } from "../src/rooms/policy.ts";
import { RoomStore } from "../src/rooms/store.ts";
import { canonicalBytes, createInvite, createRoomEpoch } from "../src/rooms/wire.ts";

const fixtureCert = join(import.meta.dir, "fixtures/room-access-tls/cert.pem");
const fixtureKey = join(import.meta.dir, "fixtures/room-access-tls/key.pem"); // Loopback test key only.
const secretId = "fixture-access-id-canary", secretValue = "fixture-access-secret-canary";

const readStatus = `
import { RoomCommands } from ${JSON.stringify(join(import.meta.dir, "../src/rooms/commands.ts"))};
import { untilThrowLoopSleepIntervalAsyncP1 as until } from ${JSON.stringify(join(import.meta.dir, "helpers/until.ts"))};
const [cwd, stateDir] = process.argv.slice(1);
const commands = new RoomCommands({ cwd, stateDir });
try {
  await commands.start();
  await until(() => commands.statusView()?.some(row => row.linkCause && row.linkCause !== "connecting") === true, "closed room link cause");
  console.log(JSON.stringify(commands.statusView()));
} finally { await commands.stop(); }
`;

const cases = [
  { name: "matching secure host", secure: true, host: "127.0.0.1", status: 403, sends: true },
  { name: "different secure host", secure: true, host: "other.example", status: 401, sends: false },
  { name: "plain WebSocket", secure: false, host: "127.0.0.1", status: 403, sends: false },
  { name: "missing secret file", secure: true, host: "127.0.0.1", status: 403, sends: false, missing: true },
  { name: "Access redirect", secure: true, host: "127.0.0.1", status: 302, sends: true },
  { name: "broker rejection", secure: false, host: "127.0.0.1", status: 101, sends: false },
] as const;

for (const scenario of cases) test(`room Access: ${scenario.name}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-room-access-")), stateDir = join(root, "state");
  const headers: { path: string; id: string | null; secret: string | null }[] = [];
  let redirected = false, brokerAuth = 0;
  const redirect = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    redirected = true; return new Response("fixture redirect target", { status: 403 });
  } });
  const scheme = scenario.secure ? "wss" : "ws";
  const broker = Bun.serve<{ room: string }>({
    hostname: "127.0.0.1", port: 0,
    ...(scenario.secure ? { tls: { cert: Bun.file(fixtureCert), key: Bun.file(fixtureKey) } } : {}),
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      headers.push({ path, id: request.headers.get("CF-Access-Client-Id"), secret: request.headers.get("CF-Access-Client-Secret") });
      if (scenario.status === 302) return Response.redirect(`http://127.0.0.1:${redirect.port}/cdn-cgi/access/login`);
      if (scenario.status === 101 && server.upgrade(request, { data: { room: path.split("/").at(-1)! } })) return;
      return new Response(secretValue, { status: scenario.status === 101 ? 500 : scenario.status });
    },
    websocket: {
      open(ws) { ws.send(canonicalBytes({ v: 1, type: "challenge", room: ws.data.room, broker: url,
        nonce: encodeBase64url(randomBytes(32)), expiresAt: Date.now() + 10_000, rosterDigest: null })); },
      message(ws) {
        brokerAuth++;
        ws.send(canonicalBytes({ v: 1, type: "error", code: "untrusted" }));
      },
    },
  });
  const url = `${scheme}://127.0.0.1:${broker.port}/`;
  try {
    expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
    mkdirSync(join(root, ".agenthub")); mkdirSync(join(root, "home"));
    const idFile = join(root, "id.txt"), secretFile = join(root, "secret.txt");
    writeFileSync(idFile, secretId, { mode: 0o600 });
    if (!("missing" in scenario)) writeFileSync(secretFile, secretValue, { mode: 0o600 });
    writeFileSync(join(root, ".agenthub/config.local.json"), JSON.stringify({ rooms: { team: { access: {
      access_hosts: [scenario.host], cf_client_id_file: idFile, cf_client_secret_file: secretFile,
    } } } }));
    // Rewriting ordinary exposure must preserve the local upgrade policy.
    new RoomPolicy(root).set("team", [], () => true);

    const store = await RoomStore.open({ stateDir: join(stateDir, "rooms") });
    let room: string, invite: Uint8Array;
    try {
      const epoch = await createRoomEpoch({ owner: store.identity, members: [{ ...store.identity.public, label: "fixture", exposedPeers: [] }] });
      await store.install({ name: "team", broker: url, wire: epoch.wire, expectedDigest: null });
      room = epoch.epoch.room;
      invite = await createInvite({ owner: store.identity, epoch: epoch.epoch, broker: url, expiresAt: Date.now() + 60_000 });
      await store.saveInvite("team", invite);
    } finally { store.close(); }

    const child = Bun.spawn([process.execPath, "-e", readStatus, root, stateDir], {
      cwd: root, env: { PATH: "/usr/bin:/bin", HOME: join(root, "home"), AGENTHUB_HOME: join(root, "home"),
        NODE_EXTRA_CA_CERTS: fixtureCert }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 7_000, killSignal: "SIGKILL",
    });
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit).toBe(0);
    const [state] = JSON.parse(out);
    if (scenario.status === 101) {
      expect(state.linkCause).toBe("broker_refused");
      expect(brokerAuth).toBeGreaterThan(0);
    } else {
      expect(state.linkCause).toBe("access_denied");
      expect(state.linkNextStep).toContain("check the Cloudflare Access policy");
    }
    expect(headers.length).toBeGreaterThan(0);
    for (const request of headers) expect(request).toEqual({ path: `/v1/rooms/${room}`,
      id: scenario.sends ? secretId : null, secret: scenario.sends ? secretValue : null });
    expect(redirected).toBe(false);
    const stored = readFileSync(join(stateDir, "rooms", "rooms.db"));
    for (const canary of [secretId, secretValue]) {
      expect(stored.includes(canary)).toBe(false);
      expect(Buffer.from(invite).includes(canary)).toBe(false);
      expect(out).not.toContain(canary);
      expect(err).not.toContain(canary);
    }
  } finally {
    broker.stop(true);
    redirect.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
