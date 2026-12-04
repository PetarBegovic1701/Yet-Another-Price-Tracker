# Price Tracker home server

PostgreSQL copy of the extension's data, an HTTP API, and automatic backups. It runs in Docker and is reached
only through your Tailscale network. See [../docs/server-plan.md](../docs/server-plan.md) for the full plan, and [../docs/deploy-and-test.md](../docs/deploy-and-test.md) for a step-by-step deploy and test.

Status: phase 3. The extension syncs with the server in both directions, the server takes a backup after each
check run, and a web app (made for phones, works in any browser) shows and edits your data. Price checks still run in the extension (server checks: phase 5).

## Services

| Service | What it does |
| --- | --- |
| `postgres` | PostgreSQL 17. Not published outside the compose network. |
| `api` | Node API and the web app on port 8787 (host: `127.0.0.1:8787`). Applies database migrations when it starts. |
| `backup` | `pg_dump` after finished check batches, plus a daily dump and screenshot snapshot. |

## Install

1. Copy `.env.example` (repository root) to `.env` and set `POSTGRES_PASSWORD` and `TZ`.
2. Start it:

   ```sh
   docker compose up -d --build
   curl http://127.0.0.1:8787/api/health
   ```

3. Forward the port to your tailnet (on the Docker host). This adds an entry and leaves other projects on port 443 as
   they are:

   ```sh
   tailscale serve --bg --tcp=8787 tcp://localhost:8787
   tailscale serve status
   ```

   The address is then `http://<host>.<tailnet>.ts.net:8787`. For HTTPS (needed to install the web app on the phone),
   use `tailscale serve --bg --https=8443 http://127.0.0.1:8787` instead: `https://<host>.<tailnet>.ts.net:8443`.

   Use `serve`, never `funnel`: funnel makes it public on the internet.

4. Make a token for each device (shown only once):

   ```sh
   docker compose exec api node src/cli.js token create laptop
   docker compose exec api node src/cli.js token list
   docker compose exec api node src/cli.js token revoke <id>
   ```

## Web app (for your phone)

1. Make a token for the phone: `docker compose exec api node src/cli.js token create phone`.
2. On the phone, with Tailscale connected, open `http://<host>.<tailnet>.ts.net:8787`.
3. Paste the token. It is kept on the phone only.
4. Add it to the home screen: **Share → Add to Home Screen** (iPhone, Safari) or **⋮ → Install app / Add to Home screen**
   (Android, Chrome). It opens like an app only on the HTTPS address. On plain HTTP it is a browser shortcut.

What it does:

- **Alerts:** price drops, targets reached, stock changes, with an unread count. Tap one to open the product.
- **Products:** search, filters (favorites, price dropped, target reached, at lowest, out of stock, problems), your
  categories, stores, sorting, and a small price chart per product.
- **Product:** price chart (1M / 3M / 1Y / all), lowest/average/highest, screenshots, recorded prices, and edits:
  favorite, target price, your categories, notes, pause, notifications, screenshots.
- **Lists:** add, rename and delete "My categories".
- **Status:** counts, the last check run and its backup, the last backup, **Back up now**, disconnect this phone.

Edits are saved on the server right away and reach the extension on its next sync. If the extension changed the same
product meanwhile, both changes are kept (field by field). On the HTTPS address, pages you opened stay readable when the phone is offline.
Adding new products and starting checks from the phone come in phase 4.

## Connect the extension

1. Make a token for the browser: `docker compose exec api node src/cli.js token create laptop`.
2. In the extension: **Dashboard → Settings → Home server**. Enter the server address (with `http://` and `:8787`, or the HTTPS address) and the token.
   Click **Test connection**, then **Save**. Chrome asks for access to the server's address: allow it.
3. Choose how to start, then click **Connect and sync**:
   - **Merge** (recommended): everything from the browser is sent, then what is only on the server comes down.
     Where both have a record, the browser's copy is kept.
   - **Replace the server's data**: the server becomes an exact copy of the browser.
   - **Replace this browser's data**: the browser becomes an exact copy of the server. Download a backup first.

After that the extension syncs after every check run, every few minutes while Chrome is open, and when Chrome starts.
**Sync now** in the same section syncs immediately. The section shows the last sync, changes waiting to be sent, and records
that could not be synced.

### How sync works

- Every change in the extension is recorded (with the fields that changed) and sent on the next sync.
  Records remember which server version they are based on.
- If the server's copy changed in the meantime (for example, you set a target price on your phone while the extension
  checked the price), only the fields the extension changed are applied. Both edits survive.
- A delete wins over an edit. Deleting a product also deletes its history, alerts and screenshots everywhere.
- A product link that exists on both sides with different ids cannot be synced. It is listed under the Home server section.
- Restoring a backup or deleting all data in the extension replaces the server's data with the browser's on the next sync.
- If the server can't be reached, the extension keeps working and sends its changes later.
- Settings sync too. The server address and token stay in each browser.

## Import a backup without the extension

In the extension: **Dashboard → Settings → Backup → Download backup (JSON)**. Tick the screenshots option to include them.

```sh
# Add or replace records from the backup, keep everything else:
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     --data-binary @price-tracker-backup.json "http://<host>.<tailnet>.ts.net:8787/api/import"

# Make the server data exactly the backup (deletes the rest first):
curl -X POST ... "http://<host>.<tailnet>.ts.net:8787/api/import?mode=replace&confirm=yes"
```

History, alert and screenshot rows get the same ids as in the upgraded extension, so importing twice does not duplicate them.

## API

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
| `GET /api/sync?since=&limit=` | Changes after a rev, in commit order: `{ rev, more, changes: [{ table, id, rev, deleted, data }] }`. |
| `POST /api/sync` | `{ changes: [{ table, id, rev, fields, data }], force? }`. `data: null` deletes. Result per change: `ok`, `merged` (with `data`), `deleted`, `conflict`. |
| `POST /api/sync/replace/start`, `/finish` | Replace the server's data with a device's full upload. |
| `PUT /api/shots/:id/image` | Screenshot image bytes (`Content-Type: image/jpeg`), after its record was pushed. |
| `GET /api/products?history=<days>` | Adds `recent` (price points of the last N days) to each product, for sparklines. |
| `PATCH /api/products/:id` | Any of `targetPrice`, `favorite`, `listIds`, `notes`, `paused`, `notify`, `screenshots`, `title`. |
| `POST /api/products/bulk` | `{ ids, patch }`, same fields. |
| `POST /api/products/lists` | `{ ids, listId, add }` adds or removes one of "My categories". |
| `DELETE /api/products/:id` | Deletes a product with its history, alerts and screenshots. |
| `POST /api/events/read` | `{ ids }` or `{ all: true }`. |
| `POST /api/lists`, `PATCH /api/lists/:id`, `DELETE /api/lists/:id` | "My categories". Deleting takes it off every product. |
| `GET /` and `/shared/…` | The web app (no token needed for the files; the app sends its token to `/api`). |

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
npm test                      # unit tests: shared rules, extract.js in Node, IndexedDB upgrade and outbox

# API tests need a throwaway PostgreSQL (the test drops and recreates its schema):
docker run -d --name pt-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17-alpine
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres npm test
```

With `TEST_DATABASE_URL`, the tests also run the extension's real sync code (`lib/sync.js`, `lib/db.js`) against a running
server, with a fake IndexedDB and a mocked `chrome.storage`.

The server imports the extension's `lib/` directly (`rules.js`, `util.js`, and `extract.js` through `src/extract.js`),
so the Docker build context is the repository root.
