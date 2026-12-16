// RoomStore.open (#1830 S7d), moved here from store.ts without behaviour changes.
import type { HubIdentity, LocalIdentityRecord } from "./crypto.ts";
import type { RoomState, Row } from "./store-types.ts";
import type { RoomStore } from "./store.ts";
import { DB_NAME, GRACE_MS, ROOM_DB_BUSY_TIMEOUT_MS, ROOM_STORE_LIMITS, RoomStoreError, RoomStoreState, SCHEMA, code, copy, digest, fail, named } from "./store-types.ts";
import { Database } from "bun:sqlite";
import { acceptRoomEpoch, brokerUrl } from "./wire.ts";
import { assertRoomCryptoReady, exportHubIdentityForStorage, generateHubIdentity, importHubIdentity } from "./crypto.ts";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "../hub/project.ts";

export async function openRoomStore(input: { stateDir: string; clock?: () => number }, create: (state: RoomStoreState) => RoomStore): Promise<RoomStore> {
    await assertRoomCryptoReady();
    const clock = input.clock ?? Date.now;
    let db: Database | undefined;
    try {
      if (existsSync(input.stateDir)) {
        const st = lstatSync(input.stateDir);
        if (!st.isDirectory() || st.isSymbolicLink()) fail("invalid");
        const entries = readdirSync(input.stateDir);
        if (entries.some(x => ![DB_NAME, `${DB_NAME}-journal`].includes(x)) || (entries.length && !entries.includes(DB_NAME))) fail("invalid");
        if ((st.mode & 0o777) !== 0o700 && entries.length) fail("invalid");
      } else mkdirSync(input.stateDir, { recursive: true, mode: 0o700 });
      chmodSync(input.stateDir, 0o700);
      const file = join(realPath(input.stateDir), DB_NAME);
      let created = false;
      if (!existsSync(file)) {
        try { const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600); closeSync(fd); created = true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
      }
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o777) !== 0o600) fail("invalid");
      db = new Database(file, { strict: true });
      db.run(`PRAGMA busy_timeout = ${ROOM_DB_BUSY_TIMEOUT_MS}`);
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;");
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== SCHEMA) fail("unsupported");
      if (version === 0) {
        if (!created) fail("corrupt");
        db.exec(`
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
          CREATE TABLE rooms (name TEXT PRIMARY KEY, room TEXT NOT NULL UNIQUE, broker TEXT NOT NULL, owner TEXT NOT NULL, epoch TEXT NOT NULL, digest TEXT NOT NULL, wire BLOB NOT NULL, previous_wire BLOB, previous_digest TEXT, previous_epoch TEXT, previous_expires INTEGER, left INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
          CREATE TABLE counters (room TEXT PRIMARY KEY, seq TEXT NOT NULL) WITHOUT ROWID;
          CREATE TABLE floors (room TEXT NOT NULL, sender TEXT NOT NULL, seq TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(room,sender)) WITHOUT ROWID;
          CREATE TABLE inbox (room TEXT NOT NULL, sender TEXT NOT NULL, seq TEXT NOT NULL, digest TEXT NOT NULL, plaintext BLOB, gap TEXT NOT NULL, UNIQUE(room,sender,seq));
          CREATE INDEX inbox_room ON inbox(room);
          CREATE TABLE invites (name TEXT NOT NULL, id TEXT PRIMARY KEY, wire BLOB NOT NULL, digest TEXT NOT NULL, expires INTEGER NOT NULL, request_digest TEXT) WITHOUT ROWID;
          CREATE TABLE outbox (room TEXT NOT NULL, digest TEXT PRIMARY KEY, wire BLOB NOT NULL, roster BLOB NOT NULL, state TEXT NOT NULL);
          CREATE TABLE pending_joins (name TEXT PRIMARY KEY, invite BLOB NOT NULL, request BLOB NOT NULL, selection TEXT) WITHOUT ROWID;
          CREATE TABLE refusals (room TEXT NOT NULL, digest TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(room,digest));
          PRAGMA user_version=1;
        `);
      }
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT 16").all().map(x => x.name).join(",");
      const legacyTables = "counters,floors,inbox,invites,meta,outbox,pending_joins,refusals,rooms";
      if (tables !== (version === 5 ? "application_attempts,application_frames,application_outbox,applications,counters,floors,inbox,invites,meta,outbox,pending_joins,person_inbox,receipt_outbox,refusals,rooms" : version === 4 ? "application_frames,application_outbox,applications,counters,floors,inbox,invites,meta,outbox,pending_joins,person_inbox,refusals,rooms" : version! >= 2 ? "application_frames,application_outbox,applications," + legacyTables : legacyTables)) fail("unsupported");
      const columns: Record<string, string[]> = {
        meta: ["key", "value"],
        rooms: ["name", "room", "broker", "owner", "epoch", "digest", "wire", "previous_wire", "previous_digest", "previous_epoch", "previous_expires", "left"],
        counters: ["room", "seq"], floors: ["room", "sender", "seq", "digest"],
        inbox: ["room", "sender", "seq", "digest", "plaintext", "gap", ...(version! >= 3 ? ["receipt_reserve"] : []), ...(version! >= 4 ? ["received_at"] : [])],
        invites: ["name", "id", "wire", "digest", "expires", "request_digest"],
        outbox: ["room", "digest", "wire", "roster", "state"], pending_joins: ["name", "invite", "request", "selection"], refusals: ["room", "digest", "reason", "at"],
      };
      for (const [table, names] of Object.entries(columns)) {
        if (db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(x => x.name).join(",") !== names.join(",")) fail("unsupported");
      }
      if (version! < 2) db.exec(`
        CREATE TABLE application_outbox (room TEXT NOT NULL, digest TEXT PRIMARY KEY, delivery_id TEXT NOT NULL, application TEXT NOT NULL, remote_peer TEXT NOT NULL, recipient TEXT NOT NULL, peer TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ack_timeout INTEGER NOT NULL, ack_deadline INTEGER, state TEXT NOT NULL, reason TEXT, late_outcome TEXT, late_reason TEXT, receipt_digest TEXT, disposition TEXT);
        CREATE INDEX application_outbox_room ON application_outbox(room);
        CREATE UNIQUE INDEX application_outbox_delivery ON application_outbox(room,delivery_id);
        CREATE TABLE applications (room TEXT NOT NULL, sender TEXT NOT NULL, application TEXT NOT NULL, content_hash TEXT NOT NULL, primary_digest TEXT NOT NULL, peer TEXT NOT NULL, trace TEXT NOT NULL, hop INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, settled_at INTEGER, disposition TEXT, disposed_at INTEGER, disposed_by TEXT, PRIMARY KEY(room,sender,application)) WITHOUT ROWID;
        CREATE INDEX applications_retention ON applications(room,settled_at);
        CREATE INDEX applications_trace ON applications(trace,hop);
        CREATE INDEX applications_status ON applications(room,state,created_at,primary_digest);
        CREATE INDEX applications_disposition ON applications(room,state,disposed_at);
        CREATE TABLE application_frames (room TEXT NOT NULL, digest TEXT NOT NULL, sender TEXT NOT NULL, application TEXT NOT NULL, PRIMARY KEY(room,digest)) WITHOUT ROWID;
        PRAGMA user_version=2;
      `);
      const applicationColumns: Record<string, string[]> = {
        application_outbox: ["room", "digest", "delivery_id", "application", "remote_peer", "recipient", "peer", "created_at", "expires_at", "ack_timeout", "ack_deadline", "state", "reason", "late_outcome", "late_reason", "receipt_digest", "disposition", ...(version === 5 ? ["content_hash"] : [])],
        applications: ["room", "sender", "application", "content_hash", "primary_digest", "peer", "trace", "hop", "state", "reason", "created_at", "settled_at", "disposition", "disposed_at", "disposed_by"],
        application_frames: ["room", "digest", "sender", "application"],
      };
      for (const [table, names] of Object.entries(applicationColumns)) {
        if (db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(x => x.name).join(",") !== names.join(",")) fail("unsupported");
      }
      for (const [index, names] of Object.entries({ application_outbox_room: ["room"], application_outbox_delivery: ["room", "delivery_id"], applications_retention: ["room", "settled_at"], applications_trace: ["trace", "hop"], applications_status: ["room", "state", "created_at", "primary_digest"], applications_disposition: ["room", "state", "disposed_at"] })) {
        if (db.query<{ name: string }, []>(`PRAGMA index_info(${index})`).all().map(x => x.name).join(",") !== names.join(",")) fail("unsupported");
      }
      if (db.query<{ name: string; unique: number }, []>("PRAGMA index_list(application_outbox)").all().find(row => row.name === "application_outbox_delivery")?.unique !== 1) fail("unsupported");
      if (version! < 3) {
        // Legacy readers must refuse the extra lane. Legacy payload JSON never manufactures a reserved admission.
        if (db.query("SELECT 1 FROM application_outbox WHERE typeof(created_at)!='integer' OR typeof(ack_timeout)!='integer' OR (ack_deadline IS NOT NULL AND (typeof(ack_deadline)!='integer' OR ack_deadline<created_at)) LIMIT 1").get()) fail("corrupt");
        db.exec("UPDATE application_outbox SET ack_deadline=CASE WHEN ack_deadline IS NULL THEN created_at+ack_timeout ELSE MIN(ack_deadline,created_at+ack_timeout) END;");
        db.exec("ALTER TABLE inbox ADD COLUMN receipt_reserve INTEGER NOT NULL DEFAULT 0 CHECK (receipt_reserve IN (0,1)); PRAGMA user_version=3;");
      }
      if (version! < 4) db.exec(`
        ALTER TABLE inbox ADD COLUMN received_at INTEGER;
        CREATE TABLE person_inbox (id TEXT PRIMARY KEY, room TEXT NOT NULL, sender TEXT NOT NULL, application TEXT NOT NULL, primary_digest TEXT NOT NULL, from_peer TEXT NOT NULL, received_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, bytes INTEGER NOT NULL, body BLOB, state TEXT NOT NULL, settled_at INTEGER);
        CREATE UNIQUE INDEX person_inbox_identity ON person_inbox(room,sender,application);
        CREATE INDEX person_inbox_room ON person_inbox(room,state,received_at,id);
        CREATE INDEX person_inbox_retention ON person_inbox(state,settled_at);
        PRAGMA user_version=4;
      `);
      if (version! < 5) db.exec(`
        UPDATE application_outbox SET ack_deadline=MIN(ack_deadline,expires_at);
        ALTER TABLE application_outbox ADD COLUMN content_hash TEXT;
        CREATE TABLE application_attempts (room TEXT NOT NULL, digest TEXT NOT NULL, delivery_id TEXT NOT NULL, application TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(room,digest)) WITHOUT ROWID;
        CREATE INDEX application_attempts_delivery ON application_attempts(room,delivery_id);
        CREATE TABLE receipt_outbox (room TEXT NOT NULL, inbound_digest TEXT NOT NULL, receipt_digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL, recipient TEXT NOT NULL, epoch TEXT NOT NULL, roster_digest TEXT NOT NULL, PRIMARY KEY(room,inbound_digest,receipt_digest)) WITHOUT ROWID;
        CREATE UNIQUE INDEX receipt_outbox_frame ON receipt_outbox(room,receipt_digest);
        INSERT INTO application_attempts(room,digest,delivery_id,application,created_at) SELECT room,digest,delivery_id,application,created_at FROM application_outbox;
        PRAGMA user_version=5;
      `);
      const attemptColumns = ["room", "digest", "delivery_id", "application", "created_at"];
      const outgoingColumns = ["room", "digest", "delivery_id", "application", "remote_peer", "recipient", "peer", "created_at", "expires_at", "ack_timeout", "ack_deadline", "state", "reason", "late_outcome", "late_reason", "receipt_digest", "disposition", "content_hash"];
      if (db.query<{ name: string }, []>("PRAGMA table_info(application_outbox)").all().map(row => row.name).join(",") !== outgoingColumns.join(",")) fail("unsupported");
      for (const table of ["application_attempts", "receipt_outbox"]) {
        if (db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name).join(",") !== (table === "application_attempts" ? attemptColumns.join(",") : "room,inbound_digest,receipt_digest,created_at,expires_at,state,recipient,epoch,roster_digest")) fail("unsupported");
      }
      for (const [index, fields] of Object.entries({ application_attempts_delivery: ["room", "delivery_id"], receipt_outbox_frame: ["room", "receipt_digest"] })) {
        if (db.query<{ name: string }, []>(`PRAGMA index_info(${index})`).all().map(row => row.name).join(",") !== fields.join(",")) fail("unsupported");
      }
      if (db.query<{ name: string; unique: number }, []>("PRAGMA index_list(receipt_outbox)").all().find(row => row.name === "receipt_outbox_frame")?.unique !== 1) fail("unsupported");
      const personColumns = ["id", "room", "sender", "application", "primary_digest", "from_peer", "received_at", "expires_at", "bytes", "body", "state", "settled_at"];
      if (db.query<{ name: string }, []>("PRAGMA table_info(person_inbox)").all().map(row => row.name).join(",") !== personColumns.join(",")) fail("unsupported");
      for (const [index, fields] of Object.entries({ person_inbox_room: ["room", "state", "received_at", "id"], person_inbox_retention: ["state", "settled_at"], person_inbox_identity: ["room", "sender", "application"] })) {
        if (db.query<{ name: string }, []>(`PRAGMA index_info(${index})`).all().map(row => row.name).join(",") !== fields.join(",")) fail("unsupported");
      }
      if (db.query<{ name: string; unique: number }, []>("PRAGMA index_list(person_inbox)").all().find(row => row.name === "person_inbox_identity")?.unique !== 1) fail("unsupported");
      if (db.query<{ quick_check: string }, []>("PRAGMA quick_check").all().some(x => x.quick_check !== "ok")) fail("corrupt");
      const meta = db.query<{ key: string; n: number }, []>("SELECT key,length(value) AS n FROM meta LIMIT 4").all();
      if (meta.length > 2 || meta.some(row => !["identity", "clock"].includes(row.key) || row.n > (row.key === "identity" ? 4096 : 32))) fail("corrupt");
      if (!created && (!meta.some(row => row.key === "identity") || !meta.some(row => row.key === "clock"))) fail("corrupt");
      let identity: HubIdentity;
      const stored = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key='identity'").get();
      if (stored) identity = await importHubIdentity(JSON.parse(stored.value) as LocalIdentityRecord);
      else {
        if (!created) fail("corrupt");
        identity = await generateHubIdentity();
        db.query("INSERT INTO meta(key,value) VALUES('identity',?)").run(JSON.stringify(await exportHubIdentityForStorage(identity)));
      }
      db.exec("COMMIT;");
      const store = create(new RoomStoreState(db, identity, clock));
      store.transaction(() => undefined);
      if ((db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM rooms").get()?.n ?? 0) > ROOM_STORE_LIMITS.rooms
        || db.query("SELECT 1 FROM rooms WHERE length(name)>32 OR length(room)>43 OR length(broker)>2048 OR length(owner)>64 OR length(epoch)>20 OR length(digest)>43 OR length(previous_epoch)>20 OR length(previous_digest)>43 OR length(wire)>524288 OR length(previous_wire)>524288 LIMIT 1").get()) fail("corrupt");
      const rows = db.query<Row, []>("SELECT * FROM rooms ORDER BY name LIMIT 65").all();
      if (rows.length > ROOM_STORE_LIMITS.rooms) fail("corrupt");
      for (const row of rows) {
        named(row.name);
        if (!(row.wire instanceof Uint8Array) || row.wire.length > 524288 || brokerUrl(row.broker) !== row.broker || ![0, 1].includes(row.left)) fail("corrupt");
        const current = await acceptRoomEpoch({ wire: row.wire, identity, pin: { room: row.room, owner: row.owner, minEpoch: row.epoch, digest: row.digest } });
        let previous: RoomState["previous"];
        const fields = [row.previous_wire, row.previous_digest, row.previous_epoch, row.previous_expires];
        if (fields.some(x => x !== null)) {
          if (fields.some(x => x === null) || !Number.isSafeInteger(row.previous_expires) || row.previous_expires! <= 0 || row.previous_expires! > store.now() + GRACE_MS || BigInt(row.previous_epoch!) + 1n !== BigInt(row.epoch)) fail("corrupt");
          const epoch = await acceptRoomEpoch({ wire: row.previous_wire!, identity, pin: { room: row.room, owner: row.owner, minEpoch: row.previous_epoch!, digest: row.previous_digest! } });
          previous = { epoch, expiresAt: row.previous_expires! };
        }
        store.rooms.set(row.name, { name: row.name, broker: row.broker, current, wire: copy(row.wire), ...(previous ? { previous } : {}), left: row.left === 1 });
      }
      try { await store.validateRows(); }
      catch { fail("corrupt"); }
      store.recoverApplications();
      store.expirePersonInbox();
      return store;
    } catch (e) {
      try { db?.exec("ROLLBACK;"); } catch { /* no transaction */ }
      try { db?.close(); } catch { /* preserve fixed refusal */ }
      if (e instanceof RoomStoreError) throw e;
      throw new RoomStoreError(code(e));
    }
}
