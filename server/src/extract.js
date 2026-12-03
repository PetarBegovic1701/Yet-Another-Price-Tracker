// Runs the extension's page reader (lib/extract.js) in Node.
//
// extract.js is a classic script that attaches PriceTrackerExtract to `self`.
// It works on a plain DOMParser document, which linkedom provides here. The
// `live` options (layout hints, scrolling) need a real browser and are not used.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { DOMParser } from 'linkedom';

const file = fileURLToPath(new URL('../../lib/extract.js', import.meta.url));
const holder = {};
vm.runInThisContext(`(function (self) {\n${readFileSync(file, 'utf8')}\n})`, { filename: file })(holder);

/** The same API the extension uses: extractProduct, findProductLinks, pageInfo, looksBlocked, ... */
export const X = holder.PriceTrackerExtract;

/**
 * Same result shape as the extension's offscreen parser (offscreen/offscreen.js).
 * Pass the page's final URL as opts.url, as background.js viaFetch() does, so relative links resolve.
 */
export function read(kind, html, opts = {}) {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  let result;
  if (kind === 'product') result = X.extractProduct(doc, opts);
  else if (kind === 'links') result = X.findProductLinks(doc, opts);
  else result = X.pageInfo(doc, opts);
  result.blocked = X.looksBlocked(doc);
  result.pageTitle = (doc.title || '').trim().slice(0, 200);
  return result;
}
