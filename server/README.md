# Price Tracker home server

PostgreSQL copy of the extension's data, an HTTP API, and automatic backups. It runs in Docker and is reached
only through your Tailscale network. See [../docs/server-plan.md](../docs/server-plan.md) for the full plan.

Status: phase 1. The server stores data, imports the extension's backups and takes backups. The extension does not sync
with it yet (phase 2), and the mobile app comes in phase 3.

## Services

| Service | What it does |
| --- | --- |
| `postgres` | PostgreSQL 17. Not published outside the compose network. |
| `api` | Node API on port 8787 (host: `127.0.0.1:8787`). Applies database migrations when it starts. |
| `backup` | `pg_dump` after finished check batches, plus a daily dump and screenshot snapshot. |

## Install

1. Copy `.env.example` (repository root) to `.env` and set `POSTGRES_PASSWORD` and `TZ`.
2. Start it:

   ```sh
   docker compose up -d --build
   curl http://127.0.0.1:8787/api/health
   ```

3. Publish it to your tailnet with HTTPS (on the Docker host):

   ```sh
   tailscale serve --bg 8787
   tailscale serve status        # shows https://<host>.<tailnet>.ts.net
   ```

   Use `serve`, never `funnel`: funnel makes it public on the internet.

4. Make a token for each device (shown only once):

   ```sh
   docker compose exec api node src/cli.js token create laptop
   docker compose exec api node src/cli.js token list
   docker compose exec api node src/cli.js token revoke <id>
   ```

## Import your current data

In the extension: **Dashboard → Settings → Backup → Download backup (JSON)**. Tick the screenshots option to include them.

```sh
# Add or replace records from the backup, keep everything else:
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     --data-binary @price-tracker-backup.json "https://<host>.<tailnet>.ts.net/api/import"

# Make the server data exactly the backup (deletes the rest first):
curl -X POST ... "https://<host>.<tailnet>.ts.net/api/import?mode=replace&confirm=yes"
```

History, alert and screenshot rows get the same ids as in the upgraded extension, so importing twice does not duplicate them.

## API (phase 1)

Every route except `/api/health` needs `Authorization: Bearer <token>`. Records have the same shape as in the extension.

| Route | |
| --- | --- |
| `GET /api/health` | No token. Checks the database. |
| `GET /api/summary` | Counts, unread alerts, last batch, last backup. |
| `GET /api/stores`, `/api/lists`, `/api/settings` | |
| `GET /api/categories?store=` | Store category pages that are watched. |
| `GET /api/products?store=&list=&category=&favorite=1&status=&q=&limit=&offset=` | |
| `GET /api/products/:id`, `/api/products/:id/history?from=&to=` | History is oldest first, times in ms. |
| `GET /api/events?product=&unread=1&before=&limit=` | Alerts, newest first. |
| `GET /api/shots?product=`, `/api/shots/:id/image` | Screenshots and their image files. |
| `POST /api/import?mode=merge\|replace&confirm=yes` | Body: the extension's backup JSON. |
| `POST /api/batches` | `{ id?, source: "extension"\|"server", reason?, startedAt? }` |
| `POST /api/batches/:id/finish` | `{ finishedAt?, summary? }`. Queues a backup. |
| `GET /api/batches`, `GET /api/backups`, `POST /api/backups` | `POST /api/backups` asks for a manual dump. |

## Backups

Files go to `BACKUP_PATH` on the host (default `./backups`):

```
backups/batch/price-tracker-YYYYMMDD-HHMMSS.dump    after finished check batches
backups/daily/price-tracker-YYYYMMDD-HHMMSS.dump    every day at BACKUP_DAILY_AT
backups/manual/...                                  POST /api/backups
backups/shots/YYYY-MM-DD/                           screenshot files (hard links, unchanged files take no space)
```

- A batch dump is taken when a batch finishes, at most once every `BACKUP_MIN_INTERVAL_MIN` (30). Batches that finish in
  between share the next dump.
- The newest `BACKUP_KEEP_BATCH` (20) batch and manual dumps, and `BACKUP_KEEP_DAILY` (30) daily dumps and snapshots, are kept.
- The backups folder is on the same disk as the database. Copy it to another machine or a cloud drive too.

### Restore

```sh
docker compose stop api backup
docker compose exec postgres dropdb -U price_tracker price_tracker
docker compose exec postgres createdb -U price_tracker price_tracker
docker compose cp backups/daily/price-tracker-YYYYMMDD-HHMMSS.dump postgres:/tmp/restore.dump
docker compose exec postgres pg_restore -U price_tracker --no-owner -d price_tracker /tmp/restore.dump
docker compose start api backup
```

Screenshot files: copy a folder from `backups/shots/` back into the `shots` volume
(`docker compose cp backups/shots/YYYY-MM-DD/. api:/data/shots/`).

## Development

```sh
cd server
npm install
npm test                      # unit tests: shared rules, extract.js in Node, IndexedDB upgrade

# API tests need a throwaway PostgreSQL (the test drops and recreates its schema):
docker run -d --name pt-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17-alpine
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres npm test
```

The server imports the extension's `lib/` directly (`rules.js`, `util.js`, and `extract.js` through `src/extract.js`),
so the Docker build context is the repository root.
