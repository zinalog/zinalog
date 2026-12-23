import { basename, dirname, join } from "path";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getDatabasePath, initializeDatabase } from "@/lib/db/core";
import {
  BackupError,
  MAX_BACKUP_UPLOAD_BYTES,
  createBackupArchive,
  inspectBackupArchive,
  restoreBackupArchive,
} from "@/lib/backup";
import { auditUserEvent } from "@/lib/auth/session";
import { getClientIp } from "@/lib/ip";
import { requireApiUser } from "@/lib/session-auth";
import { APP_VERSION_LABEL } from "@/lib/version";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function errorResponse(error: unknown): NextResponse {
  if (error instanceof BackupError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.status }
    );
  }
  console.error("[backup] request failed", error);
  return NextResponse.json(
    { error: "Backup operation failed" },
    { status: 500 }
  );
}

// GET: download a ZIP backup of the whole database.
export async function GET(req: NextRequest) {
  const auth = await requireApiUser("admin");
  if (!auth.ok) return auth.response;

  try {
    const { archive, filename, manifest } = await createBackupArchive(
      await getDb(),
      APP_VERSION_LABEL
    );

    await auditUserEvent({
      actor: auth.user,
      action: "backup_downloaded",
      resource: "backup",
      ipAddress: getClientIp(req),
      userAgent: req.headers.get("user-agent"),
      details: { bytes: archive.byteLength, counts: manifest.counts },
    });

    return new NextResponse(new Uint8Array(archive), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(archive.byteLength),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

// POST multipart/form-data:
//   file                      the backup ZIP
//   action                    "inspect" (validate only) or "restore"
//   allow_unreadable_secrets  "1" to restore despite an ENCRYPTION_KEY mismatch
export async function POST(req: NextRequest) {
  const auth = await requireApiUser("admin");
  if (!auth.ok) return auth.response;

  const declaredLength = Number(req.headers.get("content-length") ?? 0);
  if (declaredLength > MAX_BACKUP_UPLOAD_BYTES + 1024 * 1024) {
    return NextResponse.json(
      { error: "Backup file is too large", code: "too_large" },
      { status: 413 }
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json(
      { error: "Expected a multipart form upload", code: "invalid_request" },
      { status: 400 }
    );
  }

  const file = form.get("file");
  if (!(file instanceof Blob) || file.size === 0) {
    return NextResponse.json(
      { error: "Choose a backup .zip file to upload", code: "missing_file" },
      { status: 400 }
    );
  }

  const action = String(form.get("action") ?? "inspect");
  if (action !== "inspect" && action !== "restore") {
    return NextResponse.json(
      { error: "Invalid action", code: "invalid_request" },
      { status: 400 }
    );
  }

  try {
    const archive = new Uint8Array(await file.arrayBuffer());

    if (action === "inspect") {
      return NextResponse.json(await inspectBackupArchive(archive));
    }

    const databasePath = getDatabasePath();
    const result = await restoreBackupArchive(await getDb(), archive, {
      preRestoreDir: join(dirname(databasePath), "backups"),
      databaseName: databasePath,
      initialize: initializeDatabase,
      allowUnreadableSecrets: form.get("allow_unreadable_secrets") === "1",
    });

    // Written into the restored database, so the new installation keeps a
    // record of when and from what its data was restored.
    await auditUserEvent({
      actor: auth.user,
      action: "backup_restored",
      resource: "backup",
      ipAddress: getClientIp(req),
      userAgent: req.headers.get("user-agent"),
      details: {
        source_version: result.manifest.app_version,
        source_created_at: result.manifest.created_at,
        counts: result.counts,
        secrets_readable: result.secrets.readable,
      },
    });

    return NextResponse.json({
      status: "restored",
      manifest: result.manifest,
      counts: result.counts,
      secrets: result.secrets,
      pre_restore_backup: basename(result.preRestoreBackup),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
