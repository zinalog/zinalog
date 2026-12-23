import { createHash } from "crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { basename, join } from "path";
import sqlite3 from "sqlite3";
import { open, type Database as SqliteDatabase } from "sqlite";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { readMigrations } from "./migrations";
import { decryptSecret } from "./secret-crypto";

// A backup is a ZIP holding two entries:
//   manifest.json  format marker, app version, checksum, row counts
//   logs.db        a consistent SQLite snapshot taken with VACUUM INTO
// The snapshot is self-contained (no -wal/-shm companions), so the archive
// can be restored into any installation running the same or a newer release.

export const BACKUP_FORMAT = "zinalog-backup";
export const BACKUP_FORMAT_VERSION = 1;
const MANIFEST_ENTRY = "manifest.json";
const DATABASE_ENTRY = "logs.db";
const REQUIRED_TABLES = ["users", "settings", "logs", "api_keys"];

function readMegabytesEnv(name: string, fallbackMb: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  const megabytes = Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMb;
  return megabytes * 1024 * 1024;
}

/** Largest backup archive accepted for restore. */
export const MAX_BACKUP_UPLOAD_BYTES = readMegabytesEnv(
  "BACKUP_MAX_UPLOAD_MB",
  512
);
/** Largest uncompressed database accepted from an archive (zip-bomb guard). */
const MAX_DATABASE_BYTES = readMegabytesEnv("BACKUP_MAX_DATABASE_MB", 2048);

export interface BackupCounts {
  logs: number;
  users: number;
  api_keys: number;
  monitors: number;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  format_version: number;
  app_version: string;
  created_at: string;
  database: {
    file: typeof DATABASE_ENTRY;
    bytes: number;
    sha256: string;
  };
  migrations: string[];
  counts: BackupCounts;
}

export interface BackupSecretsStatus {
  /** Number of values stored encrypted with an ENCRYPTION_KEY. */
  encrypted: number;
  /** Whether this installation's ENCRYPTION_KEY decrypts all of them. */
  readable: boolean;
}

export interface BackupSummary {
  manifest: BackupManifest;
  counts: BackupCounts;
  secrets: BackupSecretsStatus;
}

export class BackupError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = "BackupError";
  }
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function timestampForFilename(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

async function openSqliteFile(filename: string): Promise<SqliteDatabase> {
  return open({ filename, driver: sqlite3.Database });
}

async function tableExists(
  database: SqliteDatabase,
  table: string
): Promise<boolean> {
  const row = await database.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [table]
  );
  return Boolean(row);
}

async function countRows(
  database: SqliteDatabase,
  table: string
): Promise<number> {
  if (!(await tableExists(database, table))) return 0;
  const row = await database.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM "${table}"`
  );
  return row?.count ?? 0;
}

async function readCounts(database: SqliteDatabase): Promise<BackupCounts> {
  return {
    logs: await countRows(database, "logs"),
    users: await countRows(database, "users"),
    api_keys: await countRows(database, "api_keys"),
    monitors: await countRows(database, "monitors"),
  };
}

async function readAppliedMigrations(
  database: SqliteDatabase
): Promise<string[]> {
  if (!(await tableExists(database, "schema_migrations"))) return [];
  const rows = await database.all<{ id: string }[]>(
    "SELECT id FROM schema_migrations ORDER BY id"
  );
  return rows.map((row) => row.id);
}

// Secrets (SMTP credentials, webhook URLs, monitor auth) are encrypted with
// the installation's ENCRYPTION_KEY. A backup restored under a different key
// keeps working, but those values can't be decrypted and must be re-entered.
async function readSecretsStatus(
  database: SqliteDatabase
): Promise<BackupSecretsStatus> {
  const values: string[] = [];

  const settingRows = await database.all<{ value: string }[]>(
    "SELECT value FROM settings WHERE value LIKE 'enc:%'"
  );
  values.push(...settingRows.map((row) => row.value));

  if (await tableExists(database, "monitors")) {
    const columns = await database.all<{ name: string }[]>(
      "PRAGMA table_info(monitors)"
    );
    const names = new Set(columns.map((column) => column.name));
    for (const column of ["headers", "basic_auth_pass"]) {
      if (!names.has(column)) continue;
      const rows = await database.all<{ value: string }[]>(
        `SELECT ${column} AS value FROM monitors WHERE ${column} LIKE 'enc:%'`
      );
      values.push(...rows.map((row) => row.value));
    }
  }

  let readable = true;
  for (const value of values) {
    try {
      decryptSecret(value);
    } catch {
      readable = false;
      break;
    }
  }

  return { encrypted: values.length, readable };
}

/** Builds a ZIP backup of the given (live) database connection. */
export async function createBackupArchive(
  database: SqliteDatabase,
  appVersion: string
): Promise<{
  archive: Buffer;
  filename: string;
  manifest: BackupManifest;
}> {
  const workDir = await mkdtemp(join(tmpdir(), "zinalog-backup-"));
  try {
    const snapshotPath = join(workDir, DATABASE_ENTRY);
    // VACUUM INTO writes a compact, transactionally consistent copy without
    // blocking writers, and folds in any pages still sitting in the WAL.
    await database.run("VACUUM INTO ?", [snapshotPath]);

    const snapshot = await openSqliteFile(snapshotPath);
    let counts: BackupCounts;
    let migrations: string[];
    try {
      await snapshot.exec("PRAGMA journal_mode = DELETE");
      counts = await readCounts(snapshot);
      migrations = await readAppliedMigrations(snapshot);
    } finally {
      await snapshot.close();
    }

    const databaseBytes = await readFile(snapshotPath);
    const createdAt = new Date();
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      format_version: BACKUP_FORMAT_VERSION,
      app_version: appVersion,
      created_at: createdAt.toISOString(),
      database: {
        file: DATABASE_ENTRY,
        bytes: databaseBytes.byteLength,
        sha256: sha256(databaseBytes),
      },
      migrations,
      counts,
    };

    const zipped = zipSync(
      {
        [MANIFEST_ENTRY]: strToU8(JSON.stringify(manifest, null, 2)),
        [DATABASE_ENTRY]: [databaseBytes, { level: 6 }],
      },
      { mtime: createdAt }
    );

    return {
      archive: Buffer.from(zipped.buffer, zipped.byteOffset, zipped.length),
      filename: `zinalog-backup-${timestampForFilename(createdAt)}.zip`,
      manifest,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function parseManifest(raw: Uint8Array): BackupManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(strFromU8(raw));
  } catch {
    throw new BackupError(
      "invalid_manifest",
      "Backup manifest is not valid JSON"
    );
  }

  const manifest = parsed as Partial<BackupManifest> | null;
  if (!manifest || manifest.format !== BACKUP_FORMAT) {
    throw new BackupError(
      "invalid_manifest",
      "This file is not a ZinaLog backup"
    );
  }
  if (
    typeof manifest.format_version !== "number" ||
    manifest.format_version > BACKUP_FORMAT_VERSION
  ) {
    throw new BackupError(
      "unsupported_format",
      `This backup was created by a newer ZinaLog release (${
        manifest.app_version ?? "unknown version"
      }). Upgrade this installation before restoring it.`
    );
  }
  if (
    !manifest.database ||
    manifest.database.file !== DATABASE_ENTRY ||
    typeof manifest.database.sha256 !== "string"
  ) {
    throw new BackupError(
      "invalid_manifest",
      "Backup manifest is missing database details"
    );
  }

  return {
    format: BACKUP_FORMAT,
    format_version: manifest.format_version,
    app_version: String(manifest.app_version ?? "unknown"),
    created_at: String(manifest.created_at ?? ""),
    database: manifest.database,
    migrations: Array.isArray(manifest.migrations)
      ? manifest.migrations.map(String)
      : [],
    counts: manifest.counts ?? { logs: 0, users: 0, api_keys: 0, monitors: 0 },
  };
}

function extractArchive(archive: Uint8Array): {
  manifest: BackupManifest;
  databaseBytes: Uint8Array;
} {
  if (archive.byteLength > MAX_BACKUP_UPLOAD_BYTES) {
    throw new BackupError(
      "too_large",
      `Backup is larger than the ${Math.round(
        MAX_BACKUP_UPLOAD_BYTES / 1024 / 1024
      )} MB limit`,
      413
    );
  }

  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(archive, {
      filter: (file) => {
        if (file.name !== MANIFEST_ENTRY && file.name !== DATABASE_ENTRY) {
          return false;
        }
        if (file.originalSize > MAX_DATABASE_BYTES) {
          throw new BackupError(
            "too_large",
            "Backup database exceeds the maximum restorable size",
            413
          );
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError("invalid_archive", "File is not a valid ZIP archive");
  }

  const rawManifest = entries[MANIFEST_ENTRY];
  const databaseBytes = entries[DATABASE_ENTRY];
  if (!rawManifest || !databaseBytes) {
    throw new BackupError(
      "invalid_archive",
      "Backup archive must contain manifest.json and logs.db"
    );
  }

  const manifest = parseManifest(rawManifest);
  if (sha256(databaseBytes) !== manifest.database.sha256) {
    throw new BackupError(
      "checksum_mismatch",
      "Backup database checksum does not match; the file may be corrupted"
    );
  }

  return { manifest, databaseBytes };
}

interface PreparedBackup extends BackupSummary {
  databasePath: string;
  dispose: () => Promise<void>;
}

// Unpacks and validates an archive into a temp directory. The caller must
// call dispose() when done with the extracted database file.
async function prepareBackup(archive: Uint8Array): Promise<PreparedBackup> {
  const { manifest, databaseBytes } = extractArchive(archive);

  const workDir = await mkdtemp(join(tmpdir(), "zinalog-restore-"));
  const dispose = () => rm(workDir, { recursive: true, force: true });
  const databasePath = join(workDir, DATABASE_ENTRY);

  try {
    await writeFile(databasePath, databaseBytes);

    let snapshot: SqliteDatabase;
    try {
      snapshot = await openSqliteFile(databasePath);
    } catch {
      throw new BackupError(
        "invalid_database",
        "Backup does not contain a readable SQLite database"
      );
    }

    try {
      try {
        await snapshot.exec("PRAGMA journal_mode = DELETE");
        const integrity = await snapshot.get<{ integrity_check: string }>(
          "PRAGMA integrity_check"
        );
        if (integrity?.integrity_check !== "ok") throw new Error("corrupt");
      } catch {
        throw new BackupError(
          "invalid_database",
          "Backup database failed its integrity check"
        );
      }

      for (const table of REQUIRED_TABLES) {
        if (!(await tableExists(snapshot, table))) {
          throw new BackupError(
            "invalid_database",
            `Backup database is missing the "${table}" table`
          );
        }
      }

      const known = new Set((await readMigrations()).map((m) => m.id));
      const unknown = (await readAppliedMigrations(snapshot)).filter(
        (id) => !known.has(id)
      );
      if (unknown.length > 0) {
        throw new BackupError(
          "newer_version",
          `This backup was created by a newer ZinaLog release (${manifest.app_version}). ` +
            "Upgrade this installation before restoring it."
        );
      }

      const admins = await snapshot.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND is_active = 1"
      );
      if (!admins?.count) {
        throw new BackupError(
          "no_admin",
          "Backup has no active administrator, so nobody could sign in after restoring it"
        );
      }

      return {
        manifest,
        counts: await readCounts(snapshot),
        secrets: await readSecretsStatus(snapshot),
        databasePath,
        dispose,
      };
    } finally {
      await snapshot.close();
    }
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Validates an archive and describes what restoring it would bring in. */
export async function inspectBackupArchive(
  archive: Uint8Array
): Promise<BackupSummary> {
  const prepared = await prepareBackup(archive);
  await prepared.dispose();
  return {
    manifest: prepared.manifest,
    counts: prepared.counts,
    secrets: prepared.secrets,
  };
}

interface RawBackupHandle {
  completed: boolean;
  step(pages: number, callback: (error: Error | null) => void): void;
  finish(callback?: (error?: Error | null) => void): void;
}

interface RawDatabaseWithBackup {
  backup(
    filename: string,
    destName: string,
    sourceName: string,
    filenameIsDest: boolean,
    callback: (error: Error | null) => void
  ): RawBackupHandle;
}

const BUSY_CODES = new Set(["SQLITE_BUSY", "SQLITE_LOCKED"]);

// Copies a database file into an open connection with SQLite's online
// backup API. The copy happens in one transaction on the destination, so it
// either replaces the whole database or leaves it untouched, and the shared
// connection stays usable for requests already holding it.
function copyFileIntoConnection(
  database: SqliteDatabase,
  sourcePath: string
): Promise<void> {
  const raw =
    database.getDatabaseInstance() as unknown as RawDatabaseWithBackup;

  return new Promise((resolve, reject) => {
    let attempts = 0;
    const backup = raw.backup(
      sourcePath,
      "main",
      "main",
      false,
      (initError) => {
        if (initError) {
          reject(initError);
          return;
        }

        const step = () => {
          backup.step(-1, (stepError) => {
            if (stepError) {
              const code = (stepError as NodeJS.ErrnoException).code ?? "";
              if (BUSY_CODES.has(code) && attempts++ < 40) {
                setTimeout(step, 250);
                return;
              }
              backup.finish(() => reject(stepError));
              return;
            }
            if (!backup.completed) {
              step();
              return;
            }
            backup.finish((finishError) =>
              finishError ? reject(finishError) : resolve()
            );
          });
        };
        step();
      }
    );
  });
}

// SQLite can't change the page size of a WAL-mode destination during a
// backup, so rewrite the incoming file to match the live database first.
async function matchPageSize(
  database: SqliteDatabase,
  databasePath: string
): Promise<void> {
  const live = await database.get<{ page_size: number }>("PRAGMA page_size");
  const snapshot = await openSqliteFile(databasePath);
  try {
    const incoming = await snapshot.get<{ page_size: number }>(
      "PRAGMA page_size"
    );
    if (live && incoming && live.page_size !== incoming.page_size) {
      await snapshot.exec(`PRAGMA page_size = ${Number(live.page_size)}`);
      await snapshot.exec("VACUUM");
    }
  } finally {
    await snapshot.close();
  }
}

declare global {
  var __backupRestoreInProgress: boolean | undefined;
}

export interface RestoreOptions {
  /** Directory for the safety snapshot of the current database. */
  preRestoreDir: string;
  /** File name prefix of the safety snapshot, normally the DB file name. */
  databaseName: string;
  /** Re-runs schema setup and migrations on the restored connection. */
  initialize: (database: SqliteDatabase) => Promise<void>;
  /** Restore even if encrypted secrets can't be decrypted with this key. */
  allowUnreadableSecrets?: boolean;
}

export interface RestoreResult extends BackupSummary {
  preRestoreBackup: string;
}

/**
 * Replaces the contents of the live database with the archive's database.
 * A snapshot of the current data is saved first, every session is signed
 * out afterwards, and a failure after the swap rolls back to the snapshot.
 */
export async function restoreBackupArchive(
  database: SqliteDatabase,
  archive: Uint8Array,
  options: RestoreOptions
): Promise<RestoreResult> {
  if (global.__backupRestoreInProgress) {
    throw new BackupError(
      "restore_in_progress",
      "Another restore is already running",
      409
    );
  }
  global.__backupRestoreInProgress = true;

  try {
    const prepared = await prepareBackup(archive);
    try {
      if (
        prepared.secrets.encrypted > 0 &&
        !prepared.secrets.readable &&
        !options.allowUnreadableSecrets
      ) {
        throw new BackupError(
          "secrets_unreadable",
          "This backup contains secrets encrypted with a different ENCRYPTION_KEY. " +
            "Set the same key on this installation, or restore anyway and re-enter " +
            "notification and monitor credentials afterwards.",
          409
        );
      }

      await matchPageSize(database, prepared.databasePath);

      await mkdir(options.preRestoreDir, { recursive: true });
      const preRestoreBackup = join(
        options.preRestoreDir,
        `${basename(options.databaseName)}.pre-restore-${timestampForFilename()}.bak`
      );
      await database.run("VACUUM INTO ?", [preRestoreBackup]);

      await copyFileIntoConnection(database, prepared.databasePath);

      try {
        await options.initialize(database);
      } catch (error) {
        console.error("[backup] restored database failed to initialize", error);
        await copyFileIntoConnection(database, preRestoreBackup);
        await options.initialize(database);
        throw new BackupError(
          "restore_failed",
          "The restored database could not be upgraded, so the previous data was put back",
          500
        );
      }

      // Sessions from the backup's installation must not carry over, and the
      // current admin's session no longer matches the restored users table.
      await database.exec(
        "DELETE FROM auth_sessions; DELETE FROM auth_challenges;"
      );

      return {
        manifest: prepared.manifest,
        counts: await readCounts(database),
        secrets: prepared.secrets,
        preRestoreBackup,
      };
    } finally {
      await prepared.dispose();
    }
  } finally {
    global.__backupRestoreInProgress = false;
  }
}
