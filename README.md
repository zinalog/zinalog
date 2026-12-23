# ZinaLog

A lightweight, self-hosted logging server with a web dashboard without the complexity of ELK or Grafana.

![ZinaLog Dashboard](./public/dashboard.png)

## Quick Start

Requires Node.js 20+

```bash
npx create-zinalog my-app
cd my-app
npm run dev
```

Open `http://localhost:4000`

## Docker

https://zinalog.com/docs/getting-started

## Features

- HTTP log ingestion (`POST /api/logs`)
- Real-time log streaming
- Dashboard for logs, errors, and metrics
- Role-based access (`admin`, `operator`, `viewer`)
- API key authentication with IP restrictions
- Rate limiting
- Alerts (email, Slack, Telegram, Discord)
- SQLite-based storage no external DB
- Backup & restore to ZIP, for moving to another server

## Data Persistence

Logs are stored locally in `./data` on your machine, not deleted on `docker compose down -v`.

If you hit permission issues:

```bash
sudo chown -R $USER:$USER data
```

## Backup & Restore

Admins can open **Administrative → Backup & Restore** to download a ZIP of the whole database (logs, issues, users, API keys, monitors, settings) and restore it on another installation. Restoring replaces all current data, saves a copy of the old database to `data/backups/`, and signs everyone out.

- Saved credentials are encrypted with `ENCRYPTION_KEY`. Use the same key on the new server, or re-enter notification and monitor credentials after restoring.
- A backup can only be restored on the same or a newer ZinaLog release.
- The upload limit defaults to 512 MB. Set `BACKUP_MAX_UPLOAD_MB` when building to change it.

## Documentation

Full docs at [zinalog.com](https://zinalog.com)
