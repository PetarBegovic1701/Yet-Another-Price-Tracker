# Plan: home server, web app and server-side price checks

Status: phases 0 to 3 done (branch `feature/home-server`). Plan date: 2026-12-03.

## Goal

- One main copy of the data in **PostgreSQL** on the home server (Docker, reachable only through Tailscale).
- The **server checks prices** around the clock. The **extension is the fallback** for stores the server cannot read
  (bot blocking, stores that need your login), and it keeps the popup, pick tools and add-from-browser flows.
- A **web app** (phone-first; installable on the home screen as a PWA) reads the data and sends actions. Actions that need the browser are relayed to the extension.
- A **backup** is made after every finished check batch, plus once a day.

## Architecture

```
 Phone browser ──tailnet (tailscale serve)──►  api  (Node 22, Fastify)  ◄──── extension
                                          │  REST + sync + commands       (IndexedDB = cache + outbox)
                                          ▼
                                       postgres ◄── checker (Node + linkedom, Playwright for JS stores)
                                          │
                                       backup (pg_dump on batch finish + daily, keep N)
```

docker-compose services: `postgres`, `api` (also serves the web app), `checker` (phase 5), `backup`. Optional: `ntfy` for phone alerts.

Everything is JavaScript, so the server reuses the extension's code directly:

- `lib/extract.js` already works on a plain `DOMParser` document. In Node it gets a `linkedom` document.
  The `live` mode (scrolling, layout hints) runs inside Playwright pages.
- `lib/util.js` (price/date helpers, `historyStats`, schedule maths) is imported as is.
- The change detection in `background.js` `applyResult()` (drop, rise, target, stock, fake drop, inflated "was" price)
  moves to a new pure module `lib/rules.js`, so the extension and the server raise **the same alerts from the same rules**.

## Data model (PostgreSQL)

Hybrid: typed columns for what is queried or synced, `data jsonb` for the rest of each record. This keeps the
records the same shape as today's IndexedDB records, so mapping stays small and new fields need no migration.

| Table | Key columns | Notes |
| --- | --- | --- |
| `stores` | `id`, `domain`, `checker` (`auto`/`server`/`extension`) | selectors, reading method etc. in `data` |
| `products` | `id`, `store_id`, `url` (unique), `favorite`, `target`, `last_price` | `category_ids`, `list_ids` as arrays |
| `history` | `id` (uuid), `product_id`, `t`, `price`, `in_stock`, `source` | append-only; index `(product_id, t)` |
| `categories` | `id`, `store_id`, `url` | store category pages that are watched |
| `lists` | `id` | "My categories" |
| `events` | `id` (uuid), `t`, `product_id`, `type`, `read` | alerts |
| `shots` | `id` (uuid), `product_id`, `t`, `file` | image files on a volume, not in the DB |
| `settings` | single row `data jsonb` | today's `chrome.storage.local.settings` |
| `commands` | `id`, `type`, `payload`, `target` (`server`/`extension`), `status`, `result` | relay queue |
| `jobs` | `id`, `kind`, `ref_id`, `lease_until`, `owner` | check queue shared by server and extension |
| `batches` | `id`, `source`, `started_at`, `finished_at`, `summary`, `backup_status` | one row per check run; finish queues a backup |
| `backups` | `id`, `kind`, `file`, `ok`, `size_bytes` | every dump the backup service took |
| `tokens` | `id`, `name`, `hash` | one per device; only the SHA-256 is stored |

Every mutable row has `rev bigint` (from one global sequence), `updated_at` and `deleted` (tombstone).
`rev` drives sync: "give me everything with `rev > N`".

## Sync between extension and server

- **Pull:** `GET /api/sync?since=<rev>` returns changed rows in all tables plus the new `rev`. The extension writes
  them into IndexedDB. It runs on every `tick` alarm, on Chrome start and after each batch.
- **Push:** the extension writes locally as today, and also appends the change to an `outbox` object store.
  `POST /api/sync` sends the outbox. Records get client-made UUIDs, so a resend is harmless.
- **Conflicts:** each outbox entry lists the fields that changed, and each local record keeps `_rev` (the server rev it
  is based on). If the server row is newer than `_rev`, only the changed fields are applied (field-level merge).
  A whole-record change (new record, `put` without a previous version) wins as a whole. Deletes win over edits.
- **Duplicate links:** a product url that exists on both sides with different ids is reported, not merged.
- **Offline:** if the server is down, the extension keeps working on IndexedDB and sends the outbox later.
- IndexedDB moves to version 3: an `outbox` store, and UUID keys for `history`, `events` and `shots`
  (today they are auto-increment numbers). The upgrade copies existing rows to new keys.

## Who checks what

- The server owns the schedule (moved from the extension's `tick`/`isDue`) and creates a `batch` with `jobs`.
- `checker` per store: `server` (server only), `extension` (only the extension), `auto` (server first; after 3
  blocked/failed reads in a row the store moves to the extension and an event says so).
- The extension leases jobs where the target is `extension` (`POST /api/jobs/lease`), runs them with today's code
  (`readProduct`, `viaTab`, `captureShot`), and reports results. The server runs `lib/rules.js` on every result,
  so alerts are the same whoever checked.
- If the server is unreachable for more than a day, the extension runs its own schedule as today
  (a safety net, so prices are still tracked).
- Politeness (per-store delay, backoff) moves into the checker with the same settings.

## Command relay (phone → server → extension)

- Data edits from the phone (target price, favorite, lists, notes, mark read, delete) write straight to Postgres.
  The extension sees them on its next pull.
- Actions become rows in `commands`: `check-now`, `check-product`, `check-category`, `add-product-url`, `take-shot`.
  The server runs what it can. Rows with the target `extension` wait for the extension.
- The extension checks for commands on every `tick`. The interval goes from 5 min to 1 min
  (`chrome.alarms` allows 30 s). Optional later: a WebSocket from the service worker for instant delivery.
- **Limit:** commands for the extension run only while desktop Chrome is running. The web app shows each command's
  status (queued, running, done, failed) so this is visible.

## Backups

- When a batch finishes (server or extension), the API marks it `pending`. The `backup` service polls for pending
  batches (no direct call between the services) and runs `pg_dump -Fc` to `/backups/batch/price-tracker-<time>.dump`. At most one dump per 30 min, so a burst of small batches does not flood the disk.
- Daily dump at 03:00 as a safety net. Keep the last 20 batch dumps and 30 daily dumps (configurable).
- Screenshot files: `rsync --link-dest` snapshot of the volume next to each daily dump.
- `GET /api/backups` lists them. Restoring uses a documented `pg_restore` command (it is not exposed in the app).
- The extension's JSON backup stays, and the server can **import** it, which is how the existing data gets in.

## Web app (for the phone)

- Plain HTML/JS like the extension (no build step), served by `api` at `/`. Reuses `ui/chart.js` and `ui/base.css`.
- Views: alerts, product list (search, favorites, My categories, store), product view (price chart, history, screenshots,
  target, notes), stores and run status, commands with their status.
- Served as plain HTTP on tailnet port 8787 (`tailscale serve --tcp`), so it does not take port 443 from other
  projects on the same machine. Installing on the home screen and offline pages need HTTPS: for that, publish it with
  `tailscale serve --https=8443` instead.
- Phone alerts: ntfy (self-hosted container) or Web Push. The server sends them for events it creates.

## Security

- Exposed only on the tailnet (`tailscale serve`, never `funnel`). Tailnet traffic is encrypted by WireGuard, also on plain HTTP. Postgres is not published outside the compose network.
- The extension and the web app use a bearer token (one per device, revocable, set in Dashboard → Settings → Server).
- The extension needs host permission for the server URL (`optional_host_permissions` already allows asking for it).

## Repository layout

```
/ (extension stays at the root: moving it changes an unpacked extension's ID and its IndexedDB)
lib/        shared: extract.js, util.js, rules.js (new)
server/     api/, checker/, backup/, migrations/, Dockerfile(s), package.json
web/        the web app
docker-compose.yml, .env.example, .dockerignore
```

## Phases

Each phase is usable on its own and leaves the extension working.

0. **Shared code.** ✅ Move the rules from `applyResult()` into `lib/rules.js` and check that the extension behaves the same.
   Make `extract.js` load in Node with linkedom. IndexedDB v3 (UUID keys, outbox).
1. **Server skeleton.** ✅ docker-compose, Postgres schema + migrations, token auth, import of the JSON backup,
   read API, backup service (daily + `POST /api/batches/:id/finish`). See [server/README.md](../server/README.md).
2. **Sync.** ✅ Extension Settings → Home server (URL, token, test, first-connect choice), pull/push with field-level
   merge, `finishRun` → finish batch → backup. Revs are commit-ordered (advisory lock in the row trigger, migration 002).
3. **Web app (read + edits).** ✅ Alerts, products (filters, sparklines), product view (chart, screenshots, edits),
   lists, status. Served by `api` from `web/`; reuses `lib/util.js`, `lib/rules.js` (alert texts), `ui/chart.js`, `ui/base.css`.
4. **Command relay.** `commands` table, extension polling, status in the web app.
5. **Server checker.** fetch + linkedom, Playwright for JS stores, scheduler and job leasing,
   `checker` per store with automatic fallback to the extension.
6. **Extras.** Server screenshots with Playwright, ntfy/Web Push alerts, optional WebSocket relay.

## Risks

- **Stores that block the server.** Requests come from your home IP (good), but without your cookies and with a
  headless browser fingerprint. Handled by `auto` fallback to the extension.
- **Playwright image size and RAM** (~1.5 GB image, ~300 MB per browser). The checker runs one browser with a
  small page pool.
- **Two schedules.** The extension's own schedule must stay off while the server is reachable, or products are checked twice.
- **Data move.** Make a JSON backup before phase 0. Phase 0 changes IndexedDB keys.
