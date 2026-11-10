// Parses pages that the background worker fetched. Service workers have no
// DOMParser, so this hidden document does the reading.

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return undefined;
  try {
    const doc = new DOMParser().parseFromString(msg.html || '', 'text/html');
    const X = self.PriceTrackerExtract;
    let result;
    if (msg.type === 'product') result = X.extractProduct(doc, msg.opts);
    else if (msg.type === 'links') result = X.findProductLinks(doc, msg.opts);
    else result = X.pageInfo(doc, msg.opts);
    result.blocked = X.looksBlocked(doc);
    result.pageTitle = (doc.title || '').trim().slice(0, 200);
    sendResponse({ ok: true, result });
  } catch (e) {
    sendResponse({ ok: false, error: String((e && e.message) || e) });
  }
  return undefined;
});
