# Deploy and test: home server, sync and web app (phases 0–3)

Branch: `feature/home-server`. Follow the parts in order. Each step says what you should see.
Commands marked **(server)** run on the home-lab machine, **(laptop)** on the computer with Chrome.

## Part A. Back up first

The extension's database is upgraded when you reload it (version 2 → 3). An upgraded database can't be opened by the old
version of the extension. Make a backup before anything else.

1. Open the extension's **Dashboard → Settings → Backup**.
2. Tick **Include screenshots** and click **Download backup (JSON)**.
3. Keep the file (`price-tracker-backup-<date>.json`) somewhere safe. You also use it in Part F if you need to roll back.

## Part B. Deploy the server

### B1. Prerequisites

- Docker with the Compose plugin (`docker compose version`) on the server.
- Tailscale on the server, the laptop and the phone, all in the same tailnet.
- In the Tailscale admin console (**DNS**), turn on **MagicDNS**, so the server has a name such as
  `homelab.tail1234.ts.net`.

### B2. Get the code onto the server

**(laptop)** Push the branch:

```sh
git push -u origin feature/home-server
```

**(server)** Clone it into the folder where it will live, for example `/opt/price-tracker`:

```sh
git clone https://github.com/PetarBegovic1701/Yet-Another-Price-Tracker.git /opt/price-tracker
cd /opt/price-tracker
git checkout feature/home-server
```

### B3. Configure

**(server)**

```sh
cp .env.example .env
openssl rand -hex 24           # copy the output (letters and digits only: a "$" in .env is read as a variable)
nano .env                      # set POSTGRES_PASSWORD=<the output>, and TZ (e.g. Europe/Belgrade)
```

Optional in `.env`: `BACKUP_PATH` (default `./backups`, next to the code), `BACKUP_DAILY_AT` (default `03:00`).

### B4. Start

**(server)**

```sh
docker compose up -d --build
docker compose ps
```

You should see `postgres` (healthy), `api` (healthy after ~20 s) and `backup` (running).

```sh
curl http://127.0.0.1:8787/api/health
docker compose logs backup
```

- `/api/health` answers `{"ok":true,...}`.
- The backup log says `Backup service: daily at 03:00 ...`. If it is already past the daily time, it also takes the first
  daily dump right away (`Backup daily ok: daily/price-tracker-....dump`).

### B5. Publish it on the tailnet

**(server)**

```sh
tailscale serve status        # look first: other projects can already use this machine
tailscale serve --bg --tcp=8787 tcp://localhost:8787
tailscale serve status
```

This forwards port 8787 on the tailnet to the API, as plain HTTP. It adds a new entry and does not change what other
projects publish on port 443. Traffic between tailnet devices is encrypted by Tailscale (WireGuard).

The server address is `http://<host>.<tailnet>.ts.net:8787`, for example `http://homelab.tail1234.ts.net:8787`.
Use it in every step below (called `<server>`). Always type the `http://` and the `:8787`.
Never use `tailscale funnel`: that would put the server on the public internet.

To remove it later: `tailscale serve --tcp=8787 tcp://localhost:8787 off`.

> **Optional: HTTPS.** Without HTTPS the web app works, but the phone cannot install it as an app and does not keep
> pages for offline use (browsers allow both only on HTTPS). To get them, publish it on a second HTTPS port instead
> (this also needs **HTTPS Certificates** on in the admin console):
> `tailscale serve --bg --https=8443 http://127.0.0.1:8787`. The address is then `https://<host>.<tailnet>.ts.net:8443`.

**(laptop)** Check it from another machine:

```sh
curl <server>/api/health
```

### B6. Make tokens

**(server)** One per device. Each token is shown only once; copy it right away.

```sh
docker compose exec api node src/cli.js token create laptop
docker compose exec api node src/cli.js token create phone
```

Later: `token list` shows them, `token revoke <id>` turns one off.

## Part C. Update and connect the extension

### C1. Load the new version

The extension must stay in **the same folder** it is loaded from now. Chrome derives an unpacked extension's id from
its folder, and a new id starts with an empty database.

**(laptop)** In the extension's folder:

```sh
git fetch
git checkout feature/home-server
```

Then in Chrome: `chrome://extensions` → Price Tracker → **Reload** (↻).

### C2. Check the extension still works (database upgrade)

| Check | Expected |
| --- | --- |
| `chrome://extensions` → Price Tracker | No **Errors** button. If there is one, open it and note the message. |
| Open the Dashboard | Same number of products, stores and categories as before. |
| Open a product | Price chart and history as before. Screenshots open in the viewer. |
| Activity | Old alerts are there; the unread badge count is unchanged. |
| Click a product's price check (or **Check all now**) | The check runs and finishes; a price change gives a notification. |
| Popup on a product page | Shows the price and history. |

If any of these fails, stop here and see Part F.

### C3. Connect to the server

1. **Dashboard → Settings → Home server**.
2. **Server address**: `<server>` (with `http://` and `:8787`). **Token**: the `laptop` token.
3. Click **Test connection**. Chrome asks for access to the server's address: **Allow**.
   You should see `Connected. The server has 0 products from 0 stores.`
4. Click **Save**.
5. Under **Start syncing**, keep **Merge (recommended)** and click **Connect and sync**.
   The first sync uploads everything (with screenshots), so it can take a minute.
   You should see a message like `Synced: 1234 sent, 0 received.`
6. The section now shows `Connected to <server>`, `Last synced just now`, `Nothing waiting to be sent`.

**(laptop)** Check the counts match the dashboard:

```sh
curl -H "Authorization: Bearer <laptop token>" <server>/api/summary
```

## Part D. Open the web app on the phone

1. Make sure the Tailscale app on the phone is connected.
2. In the phone's browser, open `<server>`.
3. Paste the `phone` token and tap **Connect**. The **Alerts** tab opens.
4. Optional: add it to the home screen. iPhone (Safari): **Share → Add to Home Screen**.
   Android (Chrome): **⋮ → Add to Home screen**. Over plain HTTP this is a shortcut that opens the browser. To install it
   as an app (no browser bars, offline pages), use the HTTPS option in B5.
5. Look through the tabs: **Alerts**, **Products** (filters, search, the small charts), a product (chart, screenshots,
   recorded prices), **Lists**, **Status**.

## Part E. Test the changes end to end

The extension syncs after each check run, every ~5 minutes while Chrome is open, and when Chrome starts.
In the tests, **Sync now** (Dashboard → Settings → Home server) skips the wait. In the web app, ↻ reloads the page.

| # | Test | Steps | Expected |
| --- | --- | --- | --- |
| 1 | Phone → extension | In the web app, open a product, set a **target price**, Save. In the extension, **Sync now**. | The product in the dashboard shows the new target. |
| 2 | Extension → phone | In the dashboard, make a product a favorite. **Sync now**. In the web app, ↻ on Products. | The star is on. |
| 3 | Edits on both sides | In the web app, write a **note** on product X. Before syncing, favorite product X in the dashboard. **Sync now**. | Product X has the note and the star, in both places. |
| 4 | Check run → backup | In the dashboard, **Check all now**. Wait until it finishes (the extension syncs by itself). Then open **Status** in the web app. | **Last check run** shows the run with **Backup: Done** (within about a minute). **(server)** `ls backups/batch` lists a new `.dump` file. Batch dumps are at most one per 30 minutes: a second run soon after shows **Waiting** until then. |
| 5 | Delete from the phone | In the web app, open a product you don't need, **Stop tracking this product**. **Sync now** in the extension. | The product, its history and its alerts are gone from the dashboard. |
| 6 | Screenshot | In the dashboard, open a product, **Take screenshot now**. **Sync now**. Open the product in the web app. | The screenshot is under **Screenshots** and opens full screen. |
| 7 | Alerts read | In the web app, **Mark all read**. **Sync now**. | The extension's badge count is cleared. |
| 8 | My categories | In the web app, **Lists** → add `Test list`, then add a product to it from the product page. **Sync now**. | `Test list` is in the dashboard sidebar with that product. |
| 9 | Server down | **(server)** `docker compose stop api`. Change a product in the dashboard, **Sync now**. | Home server section: `Last sync failed ... Can't reach the server`, a number of changes waiting to be sent. The extension keeps working. |
| 10 | Server back | **(server)** `docker compose start api`. **Sync now**. | `Last synced just now`, `Nothing waiting to be sent`. The change is on the server. |
| 11 | Web app offline | Open a few pages in the web app, then turn on airplane mode and open them again. | They still show, with an **Offline** label at the top. Edits say there is no connection. |
| 12 | Manual backup | Web app **Status → Back up now**. | Within a minute, **(server)** `ls backups/manual` shows a new file. |
| 13 | Daily backup | The next day after `BACKUP_DAILY_AT`. | **(server)** `ls backups/daily backups/shots` shows that day's dump and screenshot folder. |

### Optional: test a restore

Restoring replaces the database, so do it only if you want to see that the dumps are usable. The commands are in
[server/README.md → Restore](../server/README.md#restore).

## Part F. If something goes wrong

### Logs

**(server)**

```sh
docker compose logs -f api        # requests, sync pushes, errors
docker compose logs -f backup     # dumps and their errors
```

**(laptop)** Extension errors: `chrome://extensions` → Price Tracker → **service worker** (opens DevTools for the
background worker) and the **Errors** button.

### Common problems

| Problem | Fix |
| --- | --- |
| `Can't reach the server (...). Is Tailscale connected?` | Tailscale is off on the laptop or phone, or the address is wrong. Open `<server>/api/health` in the browser. |
| The browser changes the address to `https://` and fails | Type the full address with `http://` and `:8787`. If it still changes, use the Tailscale IP: `http://<ip>:8787` (`tailscale ip -4` on the server). |
| Another project on this machine stopped working | Its `tailscale serve` entry was replaced. Run `tailscale serve status`, then run that project's own `tailscale serve` command again. |
| `Unknown or revoked token` | Make a new token (B6) and enter it again. |
| `Chrome access to the server was not allowed` | Click **Test connection** again and choose **Allow**. |
| "records could not be synced" in the Home server section | The same product link exists twice with different ids (added separately on both sides). Delete one copy, then **Clear this list**. |
| Backup: `pg_dump failed` | `docker compose logs backup`. Usually a full disk or the backups folder not writable. |
| The web app shows an old version after an update | Close it and open it again (the cached files refresh in the background), or reload twice. |

### Rolling back the extension

The upgraded database can't be opened by the old extension, so going back needs the backup from Part A:

1. `git checkout main` in the extension folder.
2. `chrome://extensions` → Price Tracker → **Remove**. This deletes the extension's data.
3. **Load unpacked** → the same folder.
4. **Dashboard → Settings → Backup → Restore backup…** → the file from Part A.

The server can stay as it is (or `docker compose down`). Its data is kept in Docker volumes until you run `docker compose down -v`.

## Updating later

**(server)**

```sh
cd /opt/price-tracker
git pull
docker compose up -d --build     # database migrations run automatically when the api starts
```

**(laptop)** `git pull` in the extension folder, then **Reload** in `chrome://extensions`.
