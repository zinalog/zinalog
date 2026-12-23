"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  CheckCircle,
  DatabaseBackup,
  Download,
  FileArchive,
  Upload,
  X,
} from "lucide-react";
import ConfirmModal from "@/components/confirm-modal";

interface BackupCounts {
  logs: number;
  users: number;
  api_keys: number;
  monitors: number;
}

interface BackupSummary {
  manifest: {
    app_version: string;
    created_at: string;
    database: { bytes: number };
  };
  counts: BackupCounts;
  secrets: { encrypted: number; readable: boolean };
}

const cardCls =
  "bg-(--bg-card) border border-(--border) rounded-[10px] p-5 flex flex-col gap-4";
const primaryBtnCls =
  "inline-flex items-center justify-center gap-1.5 bg-(--accent-glow) border-none rounded-md py-2 px-4 text-[13px] font-semibold text-white cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed whitespace-nowrap";
const secondaryBtnCls =
  "inline-flex items-center justify-center gap-1.5 bg-transparent border border-(--border) rounded-md py-2 px-4 text-[13px] text-(--text-muted) cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed whitespace-nowrap";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown" : date.toLocaleString();
}

function filenameFromDisposition(header: string | null): string {
  const match = header?.match(/filename="([^"]+)"/);
  return match?.[1] ?? "zinalog-backup.zip";
}

function Notice({
  tone,
  children,
}: {
  tone: "success" | "error" | "warning";
  children: React.ReactNode;
}) {
  const styles = {
    success:
      "border-[rgba(63,185,80,0.25)] bg-[rgba(63,185,80,0.1)] text-(--success)",
    error:
      "border-[rgba(248,81,73,0.3)] bg-[rgba(248,81,73,0.1)] text-(--error)",
    warning:
      "border-[rgba(210,153,34,0.3)] bg-[rgba(210,153,34,0.1)] text-(--warning)",
  }[tone];
  return (
    <div
      className={`px-3 py-2 rounded-md border text-[12px] leading-normal ${styles}`}
    >
      {children}
    </div>
  );
}

export default function BackupPage() {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);

  const [downloading, setDownloading] = useState(false);
  const [downloadMessage, setDownloadMessage] = useState("");
  const [downloadError, setDownloadError] = useState("");

  const [file, setFile] = useState<File | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [summary, setSummary] = useState<BackupSummary | null>(null);
  const [restoreError, setRestoreError] = useState("");
  const [allowUnreadableSecrets, setAllowUnreadableSecrets] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState(false);

  const downloadBackup = async () => {
    setDownloading(true);
    setDownloadError("");
    setDownloadMessage("");
    try {
      const res = await fetch("/api/backup");
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setDownloadError(data.error ?? "Failed to create backup");
        return;
      }
      const blob = await res.blob();
      const name = filenameFromDisposition(
        res.headers.get("content-disposition")
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setDownloadMessage(`Downloaded ${name} (${formatBytes(blob.size)}).`);
    } catch {
      setDownloadError("Failed to create backup");
    } finally {
      setDownloading(false);
    }
  };

  const resetRestore = () => {
    setFile(null);
    setSummary(null);
    setRestoreError("");
    setAllowUnreadableSecrets(false);
    if (fileInput.current) fileInput.current.value = "";
  };

  const upload = async (selected: File, action: "inspect" | "restore") => {
    const form = new FormData();
    form.append("file", selected);
    form.append("action", action);
    if (allowUnreadableSecrets) form.append("allow_unreadable_secrets", "1");
    const res = await fetch("/api/backup", { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  };

  const chooseFile = async (selected: File | null) => {
    resetRestore();
    if (!selected) return;
    setFile(selected);
    setInspecting(true);
    try {
      const { ok, data } = await upload(selected, "inspect");
      if (!ok) {
        setRestoreError(
          data.error ?? "This file could not be read as a backup"
        );
        return;
      }
      setSummary(data as BackupSummary);
    } catch {
      setRestoreError("Failed to upload the backup file");
    } finally {
      setInspecting(false);
    }
  };

  const restore = async () => {
    if (!file) return;
    setConfirming(false);
    setRestoring(true);
    setRestoreError("");
    try {
      const { ok, data } = await upload(file, "restore");
      if (!ok) {
        setRestoreError(data.error ?? "Restore failed");
        return;
      }
      setRestored(true);
      // Every session is signed out by the restore, including this one.
      setTimeout(() => {
        router.replace("/login");
      }, 4000);
    } catch {
      setRestoreError("Restore failed");
    } finally {
      setRestoring(false);
    }
  };

  const secretsBlocked =
    summary !== null &&
    summary.secrets.encrypted > 0 &&
    !summary.secrets.readable &&
    !allowUnreadableSecrets;

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h1 className="text-[22px] font-bold mb-1">Backup &amp; Restore</h1>
        <p className="text-[13px] text-(--text-muted)">
          Download a ZIP of this installation&apos;s database, or restore one to
          move ZinaLog to another server.
        </p>
      </div>

      {/* Backup */}
      <div className={cardCls}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 basis-70">
            <div className="text-[14px] font-semibold text-foreground flex items-center gap-2">
              <DatabaseBackup size={16} />
              Create backup
            </div>
            <p className="text-[12px] text-(--text-dim) mt-1 leading-normal">
              Includes logs, issues, users, API keys, monitors, and settings.
              The snapshot is consistent and can be taken while ZinaLog is
              running.
            </p>
          </div>
          <button
            onClick={downloadBackup}
            disabled={downloading}
            className={primaryBtnCls}
          >
            <Download size={14} />
            {downloading ? "Preparing…" : "Download backup"}
          </button>
        </div>
        <Notice tone="warning">
          The backup holds password hashes, API key hashes and notification
          credentials. Store it somewhere private. Credentials encrypted with{" "}
          <code>ENCRYPTION_KEY</code> can only be read by an installation that
          uses the same key.
        </Notice>
        {downloadMessage && <Notice tone="success">{downloadMessage}</Notice>}
        {downloadError && <Notice tone="error">{downloadError}</Notice>}
      </div>

      {/* Restore */}
      <div className={cardCls}>
        <div>
          <div className="text-[14px] font-semibold text-foreground flex items-center gap-2">
            <Upload size={16} />
            Restore from backup
          </div>
          <p className="text-[12px] text-(--text-dim) mt-1 leading-normal">
            Replaces all data on this installation with the backup&apos;s data.
            A copy of the current database is saved to the server&apos;s{" "}
            <code>data/backups</code> folder first. Everyone, including you, is
            signed out afterwards.
          </p>
        </div>

        {restored ? (
          <Notice tone="success">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <CheckCircle size={14} />
              Backup restored.
            </span>{" "}
            Redirecting to sign in. Use an account from the restored backup.
          </Notice>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInput}
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                onChange={(e) => void chooseFile(e.target.files?.[0] ?? null)}
              />
              <button
                onClick={() => fileInput.current?.click()}
                disabled={inspecting || restoring}
                className={secondaryBtnCls}
              >
                <FileArchive size={14} />
                {file ? "Choose another file" : "Choose backup file"}
              </button>
              {file && (
                <span className="inline-flex items-center gap-1.5 text-[12px] text-(--text-muted) min-w-0 max-w-full">
                  <span className="truncate">{file.name}</span>
                  <span className="text-(--text-dim) shrink-0">
                    ({formatBytes(file.size)})
                  </span>
                  <button
                    onClick={resetRestore}
                    disabled={inspecting || restoring}
                    title="Clear"
                    className="bg-transparent border-none text-(--text-dim) cursor-pointer flex items-center shrink-0"
                  >
                    <X size={13} />
                  </button>
                </span>
              )}
            </div>

            {inspecting && (
              <div className="text-[12px] text-(--text-dim)">
                Checking backup…
              </div>
            )}

            {summary && (
              <div className="bg-(--bg-surface) border border-(--border) rounded-lg p-4 flex flex-col gap-3">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 text-[12px]">
                  {[
                    ["Created", formatDate(summary.manifest.created_at)],
                    ["ZinaLog version", summary.manifest.app_version],
                    [
                      "Database size",
                      formatBytes(summary.manifest.database.bytes),
                    ],
                    ["Logs", summary.counts.logs.toLocaleString()],
                    ["Users", summary.counts.users.toLocaleString()],
                    ["API keys", summary.counts.api_keys.toLocaleString()],
                    ["Monitors", summary.counts.monitors.toLocaleString()],
                  ].map(([label, value]) => (
                    <div key={label} className="min-w-0">
                      <div className="text-(--text-dim) text-[11px] uppercase tracking-[0.5px]">
                        {label}
                      </div>
                      <div className="text-foreground truncate">{value}</div>
                    </div>
                  ))}
                </div>

                {summary.secrets.encrypted > 0 && !summary.secrets.readable && (
                  <Notice tone="warning">
                    <div className="flex gap-2">
                      <AlertTriangle size={14} className="shrink-0 mt-px" />
                      <div className="flex flex-col gap-2">
                        <span>
                          {summary.secrets.encrypted} saved credential
                          {summary.secrets.encrypted === 1
                            ? " was"
                            : "s were"}{" "}
                          encrypted with a different <code>ENCRYPTION_KEY</code>
                          . Set the same key on this server to keep them, or
                          restore anyway and re-enter notification and monitor
                          credentials afterwards.
                        </span>
                        <label className="inline-flex items-center gap-2 cursor-pointer text-foreground">
                          <input
                            type="checkbox"
                            checked={allowUnreadableSecrets}
                            onChange={(e) =>
                              setAllowUnreadableSecrets(e.target.checked)
                            }
                          />
                          Restore anyway
                        </label>
                      </div>
                    </div>
                  </Notice>
                )}

                <div>
                  <button
                    onClick={() => setConfirming(true)}
                    disabled={restoring || secretsBlocked}
                    className="inline-flex items-center justify-center gap-1.5 bg-[rgba(248,81,73,0.1)] border border-[rgba(248,81,73,0.3)] rounded-md py-2 px-4 text-[13px] font-semibold text-(--error) cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    <Upload size={14} />
                    {restoring ? "Restoring…" : "Restore this backup"}
                  </button>
                </div>
              </div>
            )}

            {restoreError && <Notice tone="error">{restoreError}</Notice>}
          </>
        )}
      </div>

      {confirming && (
        <ConfirmModal
          title="Restore this backup?"
          message="All current logs, users, API keys, monitors and settings on this installation will be replaced. A copy of the current database is kept in data/backups. Everyone will be signed out."
          confirmLabel="Replace and restore"
          danger
          onConfirm={() => void restore()}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}
