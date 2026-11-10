# Price Tracker (Chrome extension)

Track product prices on any web store. You add the stores yourself.

## Install

1. Unzip `price-tracker.zip` into a folder you keep (Chrome loads the extension from it).
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `price-tracker` folder.
5. Pin the extension: click the puzzle icon in the toolbar, then the pin next to Price Tracker.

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

All data stays in your Chrome profile (IndexedDB). The extension only contacts the stores you add. Use **Settings → Download backup** to export everything as JSON, or export the price history as CSV.

## Files

| Path | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3 definition |
| `background.js` | Schedule, check queue, change detection, notifications |
| `lib/extract.js` | Reads prices, product links and pagination from a page |
| `lib/db.js` | IndexedDB storage |
| `offscreen/` | Parses fetched pages (service workers have no DOM parser) |
| `popup/` | Toolbar popup |
| `content/picker.js` | Click-to-pick selectors |
| `dashboard/` | Full dashboard |
| `ui/` | Shared styles and the price chart |
