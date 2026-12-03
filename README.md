# Price Tracker (Chrome extension)

Track product prices on any web store. You add the stores yourself.

## Install

1. Unzip `price-tracker.zip` into a folder you keep (Chrome loads the extension from it).
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `price-tracker` folder.
5. Pin the extension: click the puzzle icon in the toolbar, then the pin next to Price Tracker.

## Home server (optional)

A Docker server for your home network keeps the data in PostgreSQL, syncs with the extension
(**Dashboard → Settings → Home server**) and makes a backup after each check run.
It also serves a web app you can open on your phone (alerts, prices, charts, target prices, favorites).
Server-side price checks are planned. Setup: [server/README.md](server/README.md). Step-by-step deploy and test: [docs/deploy-and-test.md](docs/deploy-and-test.md).

## Use

1. Open a store's category page (a list of products).
2. Click the Price Tracker icon. Click **Add store**. Allow access when Chrome asks.
3. The popup lists the products on the page.
   - **Scan next pages** follows the store's pagination.
   - **Load more by scrolling** handles "infinite scroll" and "load more" buttons.
4. Keep **Watch this category daily** on to track new products automatically.
5. Click **Track N products**.

On a single product page, the popup shows the price, its history and a target price field.

Prices are checked every day at 08:00. Change the time in **Dashboard → Settings**.
Chrome must be running. If Chrome was closed at check time, the check runs when Chrome starts.

## Organize: favorites and your own categories

- Click the **★** next to a product (in the dashboard list, the product view, or the popup) to make it a favorite.
- **My categories** (dashboard sidebar → **+**) are your own groups, such as "Gift ideas" or "New PC". A product can be in several.
  They are separate from **Store categories**, which are store pages the extension watches for new products.
- Select products in the list, then use **Add to category…**, **★ Favorite** or **Export CSV** in the bar above the table.
- When you track from the popup, you can tick **Favorite** and choose a category right away.

## Screenshots

**Settings → Screenshots** saves a picture of the product page when its price changes: for favorites only, or for all products.
Nothing is saved when the price stays the same. The newest 10 per product are kept (you can change this).

- **Per product:** click the 📷 in the product list, or use the **Save when the price changes** switch in the product view.
  A dashed outline on 📷 means the product has its own setting. **Use my settings** puts it back to the Settings default.
  To change many at once, select them and use **📷 On / 📷 Off**.
- **Timeline:** the product view shows each screenshot as a point on a timeline. Green means the price went down, red means it went up.
  Click a point or a thumbnail to open the screenshot. In the viewer, ← and → go to older and newer screenshots, and Esc closes it.
- **Take screenshot now** saves one immediately.

The page opens in its own small window that doesn't take focus. Chrome places it off-screen when it allows that; otherwise it can show in a
corner for a few seconds. The window can't be minimized, because Chrome doesn't draw pages in minimized windows. The page is captured
with Chrome's debugger API, so the extension needs the `debugger` permission. Chrome shows a short "Price Tracker started debugging
this browser" bar while it captures.

## Export

**Settings → Export** gives you the following, each for all products, favorites, one of your categories, or one store:

- **Products CSV**: one row per product (price, lowest, target, stock, favorite, categories, notes).
- **Price history CSV**: every recorded price.
- **Screenshots ZIP**: one folder per store and product, plus `index.csv`.

Choose a semicolon separator if Excel puts everything into one column. That happens in locales that use a decimal comma.

## When a price is wrong or missing

Most stores publish product data (schema.org) that the extension reads. If a store does not:

- **Pick tools:** in the popup, open "Detection wrong?", click **Pick price** (or **Pick product links**), then click the element on the page. The selector is saved for the whole store.
- **Dashboard → Stores → Edit & test:** set CSS selectors, stock texts, decimal separator, and test any product or category link before you save.
- **Reading method:** stores that build pages with JavaScript need **Always open in a tab**. The default, **Automatic**, tries a fast background fetch first and opens a hidden tab only when that fails.

## What it detects

| Alert | Rule |
| --- | --- |
| Price drop | The price is lower than the last check. Set the minimum % in Settings. |
| Target reached | The price is at or below your target for that product. |
| Back in stock | The product was out of stock and is now in stock. |
| New in category | A watched category lists a product that was not there before. |
| Fake drop | A drop that is not lower than the lowest price of the last 30 days. |
| Inflated "was" price | The crossed-out price is higher than any price seen in the last 30 days. |
| Unlisted / gone | The product left its category, or its page returns 404. |

## Privacy

All data stays in your Chrome profile. The extension only contacts the stores you add.

- Products, history, alerts, stores, your categories and screenshots are in IndexedDB:
  `%LOCALAPPDATA%\Google\Chrome\User Data\<Profile>\IndexedDB\chrome-extension_<extension id>_0.indexeddb.leveldb`
- Settings are in `chrome.storage.local`: `...\<Profile>\Local Extension Settings\<extension id>`

Reloading the extension or updating its files keeps the data. **Removing** the extension deletes it.
An unpacked extension's id comes from its folder path, so loading the folder from a new location also starts with empty data.
Use **Settings → Backup → Download backup** first (tick "Include screenshots" if you want them too) and **Restore backup** afterwards.

## Files

| Path | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3 definition |
| `background.js` | Schedule, check queue, change detection, notifications |
| `lib/extract.js` | Reads prices, product links and pagination from a page |
| `lib/db.js` | IndexedDB storage |
| `lib/zip.js` | Small ZIP writer for the screenshot export |
| `offscreen/` | Parses fetched pages (service workers have no DOM parser) |
| `popup/` | Toolbar popup |
| `content/picker.js` | Click-to-pick selectors |
| `dashboard/` | Full dashboard |
| `ui/` | Shared styles and the price chart |
