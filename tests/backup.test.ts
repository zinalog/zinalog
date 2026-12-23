import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sqlite3 from "sqlite3";
import { open, type Database as SqliteDatabase } from "sqlite";
import { strToU8, unzipSync, zipSync } from "fflate";

type BackupModule = typeof import("../lib/backup");
type CoreModule = typeof import("../lib/db/core");
type CryptoModule = typeof import("../lib/secret-crypto");

const cjsRequire = createRequire(__filename);
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

let tempRoot: string;
let backup: BackupModule;
let core: CoreModule;
let secretCrypto: CryptoModule;

test.before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "zinalog-backup-test-"));
  // core resolves DATABASE_PATH at load time; point it away from data/.
  process.env.DATABASE_PATH = path.join(tempRoot, "unused", "logs.db");
  core = cjsRequire("../lib/db/core") as CoreModule;
  backup = cjsRequire("../lib/backup") as BackupModule;
  secretCrypto = cjsRequire("../lib/secret-crypto") as CryptoModule;
});

test.after(async () => {
  delete process.env.ENCRYPTION_KEY;
  await fs.rm(tempRoot, { recursive: true, force: true });
});

async function openDb(name: string): Promise<SqliteDatabase> {
  const db = await open({
    filename: path.join(tempRoot, `${name}-${Date.now()}-${Math.random()}.db`),
    driver: sqlite3.Database,
  });
  await db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  await core.initializeDatabase(db);
  return db;
}

async function addUser(
  db: SqliteDatabase,
  username: string,
  role = "admin",
  isActive = 1
): Promise<number> {
  const result = await db.run(
    "INSERT INTO users (username, password_hash, role, is_active) VALUES (?, 'x', ?, ?)",
    [username, role, isActive]
  );
  return result.lastID as number;
}

async function addLogs(db: SqliteDatabase, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await db.run(
      "INSERT INTO logs (level, message, service, fingerprint) VALUES ('error', ?, 'api', ?)",
      [`boom ${i}`, `fp-${i}`]
    );
  }
}

function restoreOptions(extra: { allowUnreadableSecrets?: boolean } = {}) {
  return {
    preRestoreDir: path.join(tempRoot, "backups"),
    databaseName: "logs.db",
    initialize: core.initializeDatabase,
    ...extra,
  };
}

async function rejectsWithCode(
  promise: Promise<unknown>,
  code: string
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof backup.BackupError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

function rezip(
  archive: Uint8Array,
  edit: (entries: Record<string, Uint8Array>) => void
): Uint8Array {
  const entries = unzipSync(archive);
  edit(entries);
  return zipSync(entries);
}

test("backup archive round-trips into another installation", async () => {
  const source = await openDb("source");
  await addUser(source, "alice");
  await addLogs(source, 3);
  const { archive, filename, manifest } = await backup.createBackupArchive(
    source,
    "9.9.9"
  );
  await source.close();

  assert.match(filename, /^zinalog-backup-.+\.zip$/);
  assert.equal(manifest.app_version, "9.9.9");
  assert.equal(manifest.counts.logs, 3);
  assert.ok(manifest.migrations.length > 0);
  assert.deepEqual(Object.keys(unzipSync(archive)).sort(), [
    "logs.db",
    "manifest.json",
  ]);

  const summary = await backup.inspectBackupArchive(archive);
  assert.deepEqual(summary.counts, {
    logs: 3,
    users: 1,
    api_keys: 0,
    monitors: 0,
  });

  const target = await openDb("target");
  const bobId = await addUser(target, "bob");
  await target.run(
    "INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES (?, 'tok', datetime('now', '+1 day'))",
    [bobId]
  );

  const result = await backup.restoreBackupArchive(
    target,
    archive,
    restoreOptions()
  );

  const users = await target.all<{ username: string }[]>(
    "SELECT username FROM users"
  );
  assert.deepEqual(
    users.map((u) => u.username),
    ["alice"]
  );
  assert.equal(result.counts.logs, 3);
  const sessions = await target.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM auth_sessions"
  );
  assert.equal(sessions?.count, 0);

  // The connection keeps working and the safety snapshot holds the old data.
  await addLogs(target, 1);
  const snapshot = await open({
    filename: result.preRestoreBackup,
    driver: sqlite3.Database,
  });
  const oldUsers = await snapshot.all<{ username: string }[]>(
    "SELECT username FROM users"
  );
  assert.deepEqual(
    oldUsers.map((u) => u.username),
    ["bob"]
  );
  await snapshot.close();
  await target.close();
});

test("rejects files that are not valid backups", async () => {
  await rejectsWithCode(
    backup.inspectBackupArchive(strToU8("not a zip")),
    "invalid_archive"
  );
  await rejectsWithCode(
    backup.inspectBackupArchive(zipSync({ "other.txt": strToU8("hi") })),
    "invalid_archive"
  );

  const source = await openDb("invalid");
  await addUser(source, "alice");
  const { archive } = await backup.createBackupArchive(source, "1.0.0");
  await source.close();

  const tampered = rezip(archive, (entries) => {
    entries["logs.db"] = strToU8("corrupted");
  });
  await rejectsWithCode(
    backup.inspectBackupArchive(tampered),
    "checksum_mismatch"
  );

  const foreign = rezip(archive, (entries) => {
    entries["manifest.json"] = strToU8(JSON.stringify({ format: "other" }));
  });
  await rejectsWithCode(
    backup.inspectBackupArchive(foreign),
    "invalid_manifest"
  );

  const future = rezip(archive, (entries) => {
    const manifest = JSON.parse(
      Buffer.from(entries["manifest.json"]).toString()
    );
    manifest.format_version = 99;
    entries["manifest.json"] = strToU8(JSON.stringify(manifest));
  });
  await rejectsWithCode(
    backup.inspectBackupArchive(future),
    "unsupported_format"
  );
});

test("rejects backups from newer releases or without an active admin", async () => {
  const newer = await openDb("newer");
  await addUser(newer, "alice");
  await newer.run(
    "INSERT INTO schema_migrations (id, name) VALUES ('29991231235959', 'future')"
  );
  const { archive: newerArchive } = await backup.createBackupArchive(
    newer,
    "99.0.0"
  );
  await newer.close();
  await rejectsWithCode(
    backup.inspectBackupArchive(newerArchive),
    "newer_version"
  );

  const noAdmin = await openDb("noadmin");
  await addUser(noAdmin, "viewer", "viewer");
  await addUser(noAdmin, "disabled-admin", "admin", 0);
  const { archive: noAdminArchive } = await backup.createBackupArchive(
    noAdmin,
    "1.0.0"
  );
  await noAdmin.close();
  await rejectsWithCode(
    backup.inspectBackupArchive(noAdminArchive),
    "no_admin"
  );
});

test("requires confirmation when secrets use a different ENCRYPTION_KEY", async () => {
  process.env.ENCRYPTION_KEY = KEY_A;
  const source = await openDb("secrets");
  await addUser(source, "alice");
  await source.run("UPDATE settings SET value = ? WHERE key = 'smtp_pass'", [
    secretCrypto.encryptSecret("hunter2"),
  ]);
  const { archive } = await backup.createBackupArchive(source, "1.0.0");
  await source.close();

  const sameKey = await backup.inspectBackupArchive(archive);
  assert.deepEqual(sameKey.secrets, { encrypted: 1, readable: true });

  process.env.ENCRYPTION_KEY = KEY_B;
  try {
    const target = await openDb("secrets-target");
    await addUser(target, "bob");
    await rejectsWithCode(
      backup.restoreBackupArchive(target, archive, restoreOptions()),
      "secrets_unreadable"
    );
    const untouched = await target.get<{ username: string }>(
      "SELECT username FROM users"
    );
    assert.equal(untouched?.username, "bob");

    const result = await backup.restoreBackupArchive(
      target,
      archive,
      restoreOptions({ allowUnreadableSecrets: true })
    );
    assert.deepEqual(result.secrets, { encrypted: 1, readable: false });
    await target.close();
  } finally {
    delete process.env.ENCRYPTION_KEY;
  }
});
