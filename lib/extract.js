/*
 * Price Tracker - page reading.
 *
 * Classic script (not a module), so the same file runs:
 *   - as an injected content script on a live store page,
 *   - inside the offscreen document on pages fetched in the background,
 *   - in extension pages.
 *
 * Everything works on a plain DOMParser document. When opts.live is true
 * (a real, rendered page), layout hints such as visibility and font size
 * are also used.
 */
(function (root) {
  'use strict';
  if (root.PriceTrackerExtract) return;

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  const clean = (s) => (s == null ? '' : String(s)).replace(/[\s   ]+/g, ' ').trim();
  const one = (v) => (Array.isArray(v) ? v[0] : v);
  const classOf = (el) => (el && el.getAttribute ? el.getAttribute('class') || '' : '');
  const round2 = (v) => Math.round(v * 100) / 100;

  function absUrl(href, base) {
    if (!href) return null;
    try { return new URL(String(href).trim(), base).href; } catch (e) { return null; }
  }

  const TRACKING_PARAM = /^(utm_[a-z_]+|gclid|gbraid|wbraid|fbclid|msclkid|yclid|srsltid|_ga|_gl|mc_cid|mc_eid|spm|scm|_hsenc|_hsmi|trk)$/i;

  function normalizeUrl(u) {
    try {
      const x = new URL(u);
      x.hash = '';
      for (const k of [...x.searchParams.keys()]) if (TRACKING_PARAM.test(k)) x.searchParams.delete(k);
      let s = x.href;
      if (s.endsWith('?')) s = s.slice(0, -1);
      return s;
    } catch (e) { return null; }
  }

  function pathKey(u) {
    try {
      const x = new URL(u);
      return x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '');
    } catch (e) { return ''; }
  }

  function hostOf(u) { try { return new URL(u).hostname.toLowerCase(); } catch (e) { return ''; } }

  function hostMatches(host, domain) {
    host = String(host || '').toLowerCase();
    domain = String(domain || '').toLowerCase().replace(/^www\./, '');
    return !!domain && (host === domain || host.endsWith('.' + domain));
  }

  function baseOf(doc, opts) {
    const page = (opts && opts.url) || doc.baseURI || '';
    const b = doc.querySelector('base[href]');
    return b ? absUrl(b.getAttribute('href'), page) || page : page;
  }

  function safeRegex(src) {
    if (!src) return null;
    try { return new RegExp(src, 'i'); } catch (e) {
      return new RegExp(String(src).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
  }

  /** CSS classes that look hand-written (not generated hashes). */
  function stableClasses(el) {
    return classOf(el).split(/\s+/).filter((c) =>
      c && c.length <= 40 &&
      !/\d{3,}/.test(c) &&
      !/^(css|sc|jsx|emotion|svelte|tw)-[a-z0-9]{4,}$/i.test(c) &&
      !/__[a-zA-Z0-9]{5,}$/.test(c) &&
      !/[:[\]/@!]/.test(c) &&
      !/^(is|has)-(active|hover|selected|loaded|visible|open|focus)/i.test(c));
  }

  function tokensOf(el) {
    if (!el || !el.getAttribute) return [];
    const raw = (classOf(el) + ' ' + (el.getAttribute('id') || '')).toLowerCase();
    return raw.split(/[\s\-_]+/).filter(Boolean);
  }

  /* ------------------------------------------------------------------ */
  /* Prices and currencies                                               */
  /* ------------------------------------------------------------------ */

  const CURRENCIES = [
    ['RSD', /\bRSD\b|\bdin(?:ara|\.)?(?![a-z])|дин/i],
    ['EUR', /€|\bEUR\b/i],
    ['GBP', /£|\bGBP\b/i],
    ['BAM', /\bKM\b|\bBAM\b/],
    ['MKD', /\bMKD\b|ден/i],
    ['HUF', /\bFt\b|\bHUF\b/],
    ['PLN', /zł|\bPLN\b/i],
    ['CZK', /Kč|\bCZK\b/i],
    ['RON', /\blei\b|\bRON\b/i],
    ['BGN', /лв|\bBGN\b/i],
    ['CHF', /\bCHF\b/],
    ['TRY', /₺|\bTRY\b/],
    ['RUB', /₽|\bRUB\b|руб/i],
    ['UAH', /₴|\bUAH\b|грн/i],
    ['INR', /₹|\bINR\b/],
    ['SEK', /\bSEK\b/], ['NOK', /\bNOK\b/], ['DKK', /\bDKK\b/],
    ['CAD', /\bCAD\b|C\$/], ['AUD', /\bAUD\b|A\$/],
    ['JPY', /\bJPY\b|¥|円/],
    ['USD', /\bUSD\b|\$/],
  ];

  function detectCurrency(text) {
    if (!text) return null;
    const s = String(text);
    for (const [code, re] of CURRENCIES) if (re.test(s)) return code;
    return null;
  }

  // Grouped thousands first ("1.299,99", "12 999"), then plain ("1299.99").
  const NUM_RE = /\d{1,3}(?:[ .,'’]\d{3})+(?:[.,]\d{1,2})?(?!\d)|\d+(?:[.,]\d+)?/;

  /**
   * Turns "12.999,00 RSD", "$1,299.99", "1 299 kr", "199,-" into a number.
   * decimal: 'auto' | ',' | '.'
   */
  function parsePrice(input, decimal) {
    if (input == null || input === '') return null;
    if (typeof input === 'number') return input > 0 && isFinite(input) ? round2(input) : null;
    let s = String(input).replace(/[    ]/g, ' ');
    s = s.replace(/[-–−]?\s?\d+(?:[.,]\d+)?\s?%/g, ' '); // drop "-20%"
    const m = s.match(NUM_RE);
    if (!m) return null;
    let n = m[0].replace(/[ '’]/g, '');
    if (decimal === ',' || decimal === '.') {
      const other = decimal === ',' ? '.' : ',';
      n = n.split(other).join('').replace(decimal, '.');
    } else {
      const hasDot = n.includes('.');
      const hasComma = n.includes(',');
      if (hasDot && hasComma) {
        const dec = n.lastIndexOf('.') > n.lastIndexOf(',') ? '.' : ',';
        n = n.split(dec === '.' ? ',' : '.').join('').replace(dec, '.');
      } else if (hasDot || hasComma) {
        const parts = n.split(hasDot ? '.' : ',');
        // "12.999" or "1,299" or "1.234.567" are thousands; "12,99" is decimal.
        n = parts.length > 2 || parts[parts.length - 1].length === 3 ? parts.join('') : parts.join('.');
      }
    }
    const v = parseFloat(n);
    return v > 0 && v < 1e10 ? round2(v) : null;
  }

  /** Structured data usually holds "1299.00"; fall back to the text parser. */
  function parseMachinePrice(v, decimal) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return parsePrice(v);
    if (/^\s*\d+(\.\d+)?\s*$/.test(String(v))) return parsePrice(parseFloat(v));
    return parsePrice(v, decimal);
  }

  const CUR_TOKENS = 'RSD|din\\.?|дин\\.?|€|EUR|\\$|USD|£|GBP|KM|BAM|zł|PLN|Ft|HUF|Kč|CZK|lei|RON|лв|BGN|CHF|kn|₺|TL|₽|₴|грн|₹|¥|ден|MKD|SEK|NOK|DKK|kr';
  const PRICE_TEXT_RE = new RegExp(
    '\\d[\\d.,\\s\\u00a0]*\\s?(?:' + CUR_TOKENS + ')(?![a-zа-я])|(?:€|\\$|£|₺|₽|₴|₹|¥|RSD|EUR|USD|GBP)\\s?\\d', 'i');

  /* ------------------------------------------------------------------ */
  /* Structured data                                                     */
  /* ------------------------------------------------------------------ */

  function typesOf(n) {
    return [].concat((n && n['@type']) || []).map((t) => String(t).replace(/^.*[/#:]/, ''));
  }
  const typeIs = (n, ...ts) => typesOf(n).some((t) => ts.includes(t));

  function readJsonLd(doc) {
    const out = [];
    const visit = (n, depth) => {
      if (!n || typeof n !== 'object' || depth > 12) return;
      if (Array.isArray(n)) { n.forEach((x) => visit(x, depth + 1)); return; }
      if (n['@type']) out.push(n);
      if (n['@graph']) visit(n['@graph'], depth + 1);
      if (n.mainEntity) visit(n.mainEntity, depth + 1);
    };
    doc.querySelectorAll('script[type="application/ld+json" i]').forEach((s) => {
      const t = s.textContent;
      if (!t || !t.trim()) return;
      let data = null;
      try { data = JSON.parse(t); } catch (e) {
        try { data = JSON.parse(t.replace(/[\u0000-\u001f]+/g, ' ').replace(/,\s*([}\]])/g, '$1')); } catch (e2) { /* broken JSON-LD */ }
      }
      if (data) visit(data, 0);
    });
    return out;
  }

  function imageOf(v, base) {
    v = one(v);
    if (!v) return null;
    if (typeof v === 'object') v = v.url || v.contentUrl || v['@id'];
    return typeof v === 'string' ? absUrl(v, base) : null;
  }

  function stockFrom(a) {
    if (a == null || a === '') return null;
    const s = String(one(a)).toLowerCase().replace(/[\s_-]/g, '');
    if (/outofstock|soldout|discontinued|^oos$|unavailable/.test(s)) return false;
    if (/instock|limitedavailability|onlineonly|instoreonly|available/.test(s)) return true;
    return null; // PreOrder, BackOrder, unknown
  }

  function collectOffers(p) {
    const out = [];
    const add = (o, extra) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach((x) => add(x, extra)); return; }
      if (typeIs(o, 'AggregateOffer')) {
        if (o.offers) add(o.offers, extra);
        out.push({ price: o.lowPrice != null ? o.lowPrice : o.price, currency: o.priceCurrency,
          availability: o.availability, aggregate: true, sku: extra.sku, name: extra.name });
        return;
      }
      let price = o.price;
      let old = null;
      let currency = o.priceCurrency;
      for (const s of [].concat(o.priceSpecification || [])) {
        if (!s || typeof s !== 'object') continue;
        const pt = String(s.priceType || '');
        if (/Strikethrough|ListPrice|SRP|MSRP|InvoicePrice/i.test(pt)) old = s.price;
        else if (price == null) { price = s.price; currency = currency || s.priceCurrency; }
      }
      out.push({ price, old, currency, availability: o.availability,
        sku: o.sku || extra.sku, name: o.name || extra.name, variant: !!extra.variant });
    };
    add(p.offers, {});
    for (const v of [].concat(p.hasVariant || [])) {
      if (v && typeof v === 'object') add(v.offers, { sku: v.sku, name: v.name, variant: true });
    }
    return out;
  }

  function fromJsonLd(doc, base, opts, dec) {
    const nodes = readJsonLd(doc);
    const prods = nodes.filter((n) => typeIs(n, 'Product', 'ProductGroup', 'IndividualProduct', 'ProductModel'));
    if (!prods.length) return null;
    const pageKey = pathKey(base);
    const scored = prods.map((p, i) => {
      const offers = collectOffers(p);
      const u = p.url || p['@id'];
      const matches = !!u && pathKey(absUrl(u, base)) === pageKey;
      let s = 0;
      if (offers.some((o) => o.price != null)) s += 4;
      if (matches) s += 3;
      if (typeIs(p, 'ProductGroup')) s += 1;
      if (p.name) s += 1;
      return { p, offers, s, i, matches };
    }).sort((a, b) => b.s - a.s || a.i - b.i);

    const withOffers = scored.filter((x) => x.offers.some((o) => o.price != null));
    // A category page that lists many products in JSON-LD is not a product page.
    if (withOffers.length > 2 && !scored[0].matches) {
      return { multiple: true, listUrls: prods.map((p) => p.url && absUrl(p.url, base)).filter(Boolean) };
    }

    const { p, offers } = scored[0];
    const priced = offers.map((o) => ({ ...o,
      priceN: parseMachinePrice(o.price, dec), oldN: parseMachinePrice(o.old, dec), stock: stockFrom(o.availability) }))
      .filter((o) => o.priceN != null);

    let chosen = null;
    if (opts.variantSku) chosen = priced.find((o) => o.sku != null && String(o.sku) === String(opts.variantSku)) || null;
    if (!chosen && priced.length) {
      const concrete = priced.filter((o) => !o.aggregate);
      const pool0 = concrete.length ? concrete : priced;
      const avail = pool0.filter((o) => o.stock !== false);
      const pool = avail.length ? avail : pool0;
      chosen = pool.reduce((a, b) => (b.priceN < a.priceN ? b : a));
    }

    let inStock = null;
    if (chosen && opts.variantSku && String(chosen.sku) === String(opts.variantSku)) inStock = chosen.stock;
    else if (priced.some((o) => o.stock === true)) inStock = true;
    else if (priced.length && priced.every((o) => o.stock === false)) inStock = false;
    else if (!priced.length && offers.length) inStock = stockFrom(offers[0].availability);

    const concrete = priced.filter((o) => !o.aggregate);
    const distinct = new Set(concrete.map((o) => o.priceN + '|' + o.sku));
    const brand = one(p.brand);

    return {
      source: 'jsonld',
      title: clean(p.name) || null,
      image: imageOf(p.image, base),
      price: chosen ? chosen.priceN : null,
      oldPrice: chosen && chosen.oldN && chosen.oldN > chosen.priceN ? chosen.oldN : null,
      currency: (chosen && chosen.currency) || (offers[0] && offers[0].currency) || null,
      inStock,
      sku: (p.sku != null ? String(p.sku) : null) || (chosen && chosen.sku != null ? String(chosen.sku) : null),
      gtin: [p.gtin13, p.gtin, p.gtin12, p.gtin14, p.gtin8, p.ean].map(one).find(Boolean) || null,
      brand: brand ? clean(typeof brand === 'object' ? brand.name : brand) || null : null,
      variants: distinct.size > 1
        ? concrete.slice(0, 60).map((o) => ({ sku: o.sku != null ? String(o.sku) : null, name: clean(o.name) || null, price: o.priceN, inStock: o.stock }))
        : null,
    };
  }

  function mdValue(el, base) {
    for (const a of ['content', 'value']) if (el.hasAttribute(a)) return el.getAttribute(a);
    const tag = el.tagName;
    if (tag === 'LINK' || tag === 'A') return absUrl(el.getAttribute('href'), base);
    if (tag === 'IMG') return absUrl(el.getAttribute('src'), base);
    if (tag === 'TIME') return el.getAttribute('datetime') || clean(el.textContent);
    return clean(el.textContent);
  }

  function fromMicrodata(doc, base, dec) {
    const scope = doc.querySelector('[itemtype*="schema.org/Product" i]');
    if (!scope) return null;
    const own = (prop) => [...scope.querySelectorAll('[itemprop~="' + prop + '"]')]
      .find((el) => el.parentElement && el.parentElement.closest('[itemscope]') === scope);
    const any = (prop) => scope.querySelector('[itemprop~="' + prop + '"]');
    const priceEl = any('price') || any('lowPrice');
    const priceRaw = priceEl ? mdValue(priceEl, base) : null;
    const curEl = any('priceCurrency');
    const avEl = any('availability');
    const nameEl = own('name');
    const imgEl = own('image');
    const skuEl = own('sku');
    const gtinEl = own('gtin13') || own('gtin') || own('gtin12') || own('gtin8');
    const price = parseMachinePrice(priceRaw, dec);
    return {
      source: 'microdata',
      price,
      currency: (curEl && mdValue(curEl, base)) || (priceEl ? detectCurrency(priceEl.textContent) : null),
      inStock: avEl ? stockFrom(mdValue(avEl, base)) : null,
      title: nameEl ? clean(mdValue(nameEl, base)) : null,
      image: imgEl ? mdValue(imgEl, base) : null,
      sku: skuEl ? clean(mdValue(skuEl, base)) : null,
      gtin: gtinEl ? clean(mdValue(gtinEl, base)) : null,
      oldPrice: null,
    };
  }

  function metaContent(doc, names) {
    for (const n of names) {
      const el = doc.querySelector('meta[property="' + n + '" i],meta[name="' + n + '" i],meta[itemprop="' + n + '" i]');
      const v = el && el.getAttribute('content');
      if (v && v.trim()) return v.trim();
    }
    return null;
  }

  function fromMeta(doc, base, dec) {
    const raw = metaContent(doc, ['product:sale_price:amount', 'product:price:amount', 'og:price:amount', 'price']);
    const old = metaContent(doc, ['product:original_price:amount', 'product:regular_price:amount']);
    const price = parseMachinePrice(raw, dec);
    const oldN = parseMachinePrice(old, dec);
    return {
      source: 'meta',
      price,
      oldPrice: oldN && price && oldN > price ? oldN : null,
      currency: metaContent(doc, ['product:sale_price:currency', 'product:price:currency', 'og:price:currency', 'priceCurrency']),
      inStock: stockFrom(metaContent(doc, ['product:availability', 'og:availability', 'availability'])),
      title: metaContent(doc, ['og:title', 'twitter:title']),
      image: absUrl(metaContent(doc, ['og:image', 'twitter:image']), base),
    };
  }

  /* ------------------------------------------------------------------ */
  /* Heuristics (no structured data)                                     */
  /* ------------------------------------------------------------------ */

  const PRICE_CAND_SEL = [
    '[itemprop="price"]', '[class*="price" i]', '[id*="price" i]', '[class*="cena" i]', '[id*="cena" i]',
    '[class*="cijena" i]', '[class*="preis" i]', '[class*="prix" i]', '[class*="precio" i]', '[class*="prezzo" i]',
    '[class*="amount" i]', '[data-price]', '[data-price-amount]', '[data-product-price]',
  ].join(',');

  const OLD_STANDALONE = new Set(['old', 'was', 'regular', 'strike', 'striked', 'strikethrough', 'crossed', 'before',
    'original', 'compare', 'compareat', 'msrp', 'rrp', 'uvp', 'stara', 'stare', 'redovna', 'nekadasnja']);
  const OLD_WORD = '(?:old|was|regular|before|previous|prev|strike|striked|strikethrough|crossed|compare|compareat|original|retail|list|msrp|rrp|uvp|stara|stare|redovna|redovn|nekadasnja|bivsa|standard)';
  const PRICE_WORD = '(?:price|prices|cena|cene|cijena|preis|prix|precio|prezzo|amount)';
  const OLD_COMBINED_RE = new RegExp(OLD_WORD + '[-_]*' + PRICE_WORD + '|' + PRICE_WORD + '[-_]*' + OLD_WORD, 'i');

  /** Is this element (or a close parent) a crossed-out / "was" price? */
  function isOldish(el, allowRegular) {
    let e = el;
    for (let i = 0; e && i < 4; e = e.parentElement, i++) {
      if (/^(DEL|S|STRIKE)$/.test(e.tagName)) return true;
      if (i > 2) continue;
      const pt = e.getAttribute && e.getAttribute('data-price-type');
      if (pt && /old|regular|was|list/i.test(pt) && !(allowRegular && /regular/i.test(pt))) return true;
      const cls = classOf(e).split(/\s+/).filter(Boolean);
      for (const c of cls) {
        const lc = c.toLowerCase();
        if (allowRegular && /regular/.test(lc)) continue;
        if (OLD_STANDALONE.has(lc) || OLD_COMBINED_RE.test(lc)) return true;
      }
    }
    return false;
  }

  const NOISE_LIST = new Set(['related', 'recommended', 'recommendation', 'recommendations', 'recommend', 'similar',
    'upsell', 'upsells', 'crosssell', 'crosssells', 'alsobought', 'recent', 'recently', 'viewed', 'lastviewed',
    'bundle', 'preporuka', 'preporuceno', 'preporucujemo', 'slicni', 'povezani', 'pregledani']);
  const NOISE_PRICE = new Set([...NOISE_LIST, 'slider', 'carousel', 'swiper', 'minicart', 'installment',
    'installments', 'rata', 'rate', 'rates', 'shipping', 'delivery', 'dostava', 'monthly', 'loyalty', 'points',
    'bodovi', 'newsletter', 'breadcrumb', 'breadcrumbs', 'menu', 'megamenu', 'navigation', 'filter', 'filters',
    'facet', 'facets', 'cross', 'accessories']);

  function isNoise(el, set) {
    if (el.closest && el.closest('header,footer,nav')) return true;
    for (let e = el; e && e.tagName && e.tagName !== 'BODY'; e = e.parentElement) {
      for (const t of tokensOf(e)) if (set.has(t)) return true;
    }
    return false;
  }

  function visible(el) {
    try {
      if (el.offsetParent !== null) return true;
      const cs = getComputedStyle(el);
      return cs.position === 'fixed' && cs.display !== 'none' && cs.visibility !== 'hidden';
    } catch (e) { return true; }
  }

  /** Text of el without crossed-out children. */
  function priceText(el) {
    for (const a of ['data-price-amount', 'data-price', 'data-product-price', 'content']) {
      const v = el.getAttribute(a);
      if (v && /\d/.test(v)) return v;
    }
    if (!el.querySelector('del,s,strike')) return clean(el.textContent);
    const c = el.cloneNode(true);
    c.querySelectorAll('del,s,strike').forEach((x) => x.remove());
    return clean(c.textContent);
  }

  function heuristicPrice(doc, opts, dec) {
    const all = [...doc.querySelectorAll(PRICE_CAND_SEL)];
    const h1 = doc.querySelector('h1');
    const pass = (allowRegular) => {
      let best = null;
      let afterRank = 0;
      for (const el of all) {
        if (el.closest('del,s,strike') || isOldish(el, allowRegular) || isNoise(el, NOISE_PRICE)) continue;
        if (/^(SCRIPT|STYLE|META|LINK|INPUT|SELECT|OPTION|BUTTON|FORM)$/.test(el.tagName) && !el.hasAttribute('content')) continue;
        const inner = el.querySelector(PRICE_CAND_SEL);
        if (inner && [...el.querySelectorAll(PRICE_CAND_SEL)].some((d) => /\d/.test(d.textContent) && !isOldish(d, allowRegular))) continue;
        const text = priceText(el);
        if (!text || text.length > 80 || !/\d/.test(text)) continue;
        const v = parsePrice(text, dec);
        if (v == null) continue;
        const cur = detectCurrency(text);
        if (!cur && v < 5) continue;
        if (opts.live && !visible(el)) continue;
        let score = 0;
        if (el.getAttribute('itemprop') === 'price') score += 3;
        if (cur) score += 2;
        if (/(sale|special|final|current|actual|now|new|akcij|akcijsk|promo|discount|snizen|web)/i.test(classOf(el))) score += 1;
        if (h1) {
          // eslint-disable-next-line no-bitwise
          const after = h1.compareDocumentPosition(el) & 4;
          if (after) { score += Math.max(0, 3 - afterRank * 0.5); afterRank++; } else score -= 1;
        }
        if (opts.live) {
          try { score += Math.min(4, parseFloat(getComputedStyle(el).fontSize) / 8); } catch (e) { /* ignore */ }
        }
        if (!best || score > best.score) best = { el, value: v, text, score };
      }
      return best;
    };
    return pass(false) || pass(true);
  }

  const OLD_SEL = 'del,s,strike,[class*="old" i],[class*="regular" i],[class*="was" i],[class*="before" i],[class*="strike" i],[class*="compare" i],[class*="stara" i],[class*="redovn" i],[class*="original" i],[data-price-type]';

  function heuristicOldPrice(doc, priceEl, price, dec) {
    if (!price) return null;
    const plausible = (el) => {
      if (!/^(DEL|S|STRIKE)$/.test(el.tagName) && !isOldish(el)) return null;
      const v = parsePrice(el.getAttribute('data-price-amount') || el.textContent, dec);
      return v && v > price * 1.01 && v <= price * 5 ? v : null;
    };
    if (priceEl) {
      let scope = priceEl;
      for (let i = 0; i < 4 && scope.parentElement; i++) {
        scope = scope.parentElement;
        for (const el of scope.querySelectorAll(OLD_SEL)) { const v = plausible(el); if (v) return v; }
      }
      return null;
    }
    const h1 = doc.querySelector('h1');
    for (const el of doc.querySelectorAll(OLD_SEL)) {
      if (isNoise(el, NOISE_PRICE)) continue;
      // eslint-disable-next-line no-bitwise
      if (h1 && !(h1.compareDocumentPosition(el) & 4)) continue;
      const v = plausible(el);
      if (v) return v;
    }
    return null;
  }

  const OUT_RE = /out of stock|sold out|unavailable|not available|currently unavailable|nema na stanju|nije dostupn|nedostupn|rasprodat|nema na lageru|trenutno nema|нема на стању|није доступ|недоступ|распродат|ausverkauft|nicht (mehr )?verfügbar|nicht lieferbar|épuisé|rupture de stock|agotado|esaurito|brak w magazynie|niedostępny|nincs készleten|není skladem|nu este în stoc|изчерпан/i;
  const IN_RE = /in stock|available|na stanju|dostupn|na lageru|raspoloživ|raspoloziv|на стању|доступ|на лагеру|auf lager|lieferbar|verfügbar|en stock|disponible|disponibile|w magazynie|dostępny|készleten|skladem|în stoc|в наличност/i;
  const STOCK_SEL = '[class*="stock" i],[class*="availab" i],[class*="stanje" i],[class*="dostup" i],[class*="lager" i],[id*="stock" i],[id*="availab" i],[itemprop="availability"]';

  function stockFromText(text, inRe, outRe) {
    if (!text) return null;
    if ((outRe || OUT_RE).test(text)) return false;
    if ((inRe || IN_RE).test(text)) return true;
    return null;
  }

  function heuristicStock(doc) {
    for (const el of doc.querySelectorAll(STOCK_SEL)) {
      if (isNoise(el, NOISE_LIST)) continue;
      const t = clean(el.getAttribute('content') || el.textContent);
      if (!t || t.length > 100) continue;
      const v = stockFromText(t);
      if (v !== null) return v;
    }
    return null;
  }

  function selectorText(doc, sel) {
    if (!sel) return null;
    let el;
    try { el = doc.querySelector(sel); } catch (e) { return { error: 'Invalid selector: ' + sel }; }
    if (!el) return null;
    const content = el.getAttribute('content');
    let text = content && content.trim() ? content : priceText(el);
    if (!/\d/.test(text)) text = clean(el.textContent);
    return { el, text };
  }

  /* ------------------------------------------------------------------ */
  /* Product page                                                        */
  /* ------------------------------------------------------------------ */

  function extractProduct(doc, opts) {
    opts = opts || {};
    const base = baseOf(doc, opts);
    const dec = opts.decimal || 'auto';
    const sel = opts.selectors || {};
    const r = {
      url: base, title: null, image: null, price: null, oldPrice: null, currency: null, inStock: null,
      sku: null, gtin: null, brand: null, variants: null, source: null, confidence: null,
      multipleProducts: false, warnings: [],
    };

    const ld = fromJsonLd(doc, base, opts, dec);
    if (ld && ld.multiple) r.multipleProducts = true;
    const structured = [ld && !ld.multiple ? ld : null, fromMicrodata(doc, base, dec), fromMeta(doc, base, dec)].filter(Boolean);

    let priceEl = null;
    let priceSrc = null;

    // 1. A selector the user picked wins.
    if (sel.price) {
      const t = selectorText(doc, sel.price);
      if (t && t.error) r.warnings.push(t.error);
      else if (t) {
        const v = parsePrice(t.text, dec);
        if (v != null) {
          r.price = v; r.source = 'selector'; r.confidence = 'high'; priceEl = t.el;
          r.currency = detectCurrency(t.text);
        }
      }
      if (r.price == null) r.warnings.push('The saved price selector found nothing on this page.');
    }

    // 2. Structured data (JSON-LD, microdata, meta tags).
    if (r.price == null && !r.multipleProducts) {
      priceSrc = structured.find((s) => s.price != null) || null;
      if (priceSrc) {
        r.price = priceSrc.price; r.source = priceSrc.source; r.confidence = 'high';
        r.currency = priceSrc.currency || null; r.oldPrice = priceSrc.oldPrice || null;
      }
    }

    // 3. Best guess from the page.
    if (r.price == null && !opts.noHeuristic) {
      const h = heuristicPrice(doc, opts, dec);
      if (h) {
        r.price = h.value; r.source = 'heuristic'; r.confidence = 'low'; priceEl = h.el;
        r.currency = detectCurrency(h.text);
      }
    }

    // Fill the rest from every source, first value wins.
    const firstOf = (key) => { for (const s of structured) if (s[key] != null && s[key] !== '') return s[key]; return null; };
    r.currency = r.currency || firstOf('currency') || opts.currency || null;
    if (r.currency) r.currency = String(r.currency).toUpperCase().slice(0, 3);
    r.sku = firstOf('sku');
    r.gtin = firstOf('gtin');
    r.brand = firstOf('brand');
    r.variants = (ld && !ld.multiple && ld.variants) || null;

    // Old ("was") price.
    if (sel.oldPrice) {
      const t = selectorText(doc, sel.oldPrice);
      const v = t && !t.error ? parsePrice(t.text, dec) : null;
      r.oldPrice = v && r.price && v > r.price ? v : null;
    } else if (!r.oldPrice) {
      r.oldPrice = firstOf('oldPrice') || heuristicOldPrice(doc, priceEl, r.price, dec);
    }

    // Stock.
    const inRe = opts.inStockPattern ? safeRegex(opts.inStockPattern) : null;
    const outRe = opts.outOfStockPattern ? safeRegex(opts.outOfStockPattern) : null;
    if (sel.stock) {
      let el = null;
      try { el = doc.querySelector(sel.stock); } catch (e) { r.warnings.push('Invalid stock selector.'); }
      if (opts.stockPresence) r.inStock = !!el;
      else if (el) r.inStock = stockFromText(clean(el.getAttribute('content') || el.textContent), inRe, outRe);
    }
    if (r.inStock == null) {
      const s = ld && !ld.multiple && ld.inStock != null ? ld.inStock : firstOf('inStock');
      r.inStock = s != null ? s : heuristicStock(doc);
    }
    if (r.inStock == null && (inRe || outRe)) {
      const body = clean(doc.body ? doc.body.textContent : '').slice(0, 200000);
      if (outRe && outRe.test(body)) r.inStock = false;
      else if (inRe && inRe.test(body)) r.inStock = true;
    }

    // Title and image.
    const h1 = doc.querySelector('h1');
    if (sel.title) { const t = selectorText(doc, sel.title); if (t && t.el) r.title = clean(t.el.textContent); }
    r.title = r.title || (ld && !ld.multiple && ld.title) || (structured[1] && structured[1].title) ||
      clean(h1 && h1.textContent) || metaContent(doc, ['og:title']) || clean(doc.title) || null;
    if (r.title) r.title = r.title.slice(0, 300);
    r.image = firstOf('image');
    if (!r.image) {
      const img = doc.querySelector('[itemprop="image"][src], .product img[src], main img[src]');
      r.image = img ? absUrl(img.getAttribute('src'), base) : null;
    }

    r.isProductPage = r.price != null && !r.multipleProducts && (r.confidence === 'high' || !!h1);
    return r;
  }

  /* ------------------------------------------------------------------ */
  /* Category pages: product links                                       */
  /* ------------------------------------------------------------------ */

  const EXCLUDE_PATH_RE = /\/(cart|basket|korpa|kosarica|checkout|kasa|login|logout|signin|sign-in|register|registracija|account|nalog|moj-nalog|my-account|customer|wishlist|lista-zelja|compare|uporedi|poredjenje|contact|kontakt|help|pomoc|faq|blog|news|vesti|about|o-nama|terms|uslovi|privacy|privatnost|newsletter)(\/|$|\?|\.)|add[-_]?to[-_]?(cart|wishlist|compare)|[?&](add-to-cart|add_to_wishlist|addtocart)=/i;
  const PRODUCT_PATH_RE = /\/(p|product|products|proizvod|proizvodi|artikal|artikli|artikl|item|items|dp|produkt|produit|producto|prodotto)\/[^/]+|[-_/]p[-_]?\d{3,}|[-_/]\d{5,}(?:[-_/.]|$)|\.html?$/i;

  function makeAccept(base, opts) {
    const domain = opts.domain || hostOf(base).replace(/^www\./, '');
    const pagePath = pathKey(base);
    const urlRe = opts.productUrlPattern ? safeRegex(opts.productUrlPattern) : null;
    const cache = new Map();
    return (href) => {
      if (href == null) return null;
      if (cache.has(href)) return cache.get(href);
      let res = null;
      const h = String(href).trim();
      if (h && h[0] !== '#' && !/^(javascript|mailto|tel|data):/i.test(h)) {
        const u = absUrl(h, base);
        let x = null;
        try { x = u && new URL(u); } catch (e) { x = null; }
        if (x && /^https?:$/.test(x.protocol) && hostMatches(x.hostname, domain) && x.pathname !== '/' &&
            !EXCLUDE_PATH_RE.test(x.pathname + x.search)) {
          const n = normalizeUrl(u);
          if (n && pathKey(n) !== pagePath && (!urlRe || urlRe.test(n))) res = n;
        }
      }
      cache.set(href, res);
      return res;
    };
  }

  function firstImage(el, base) {
    const img = el.querySelector('img');
    if (!img) return null;
    const src = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') ||
      img.getAttribute('src') || (img.getAttribute('srcset') || '').split(/\s+/)[0];
    return src && !/^data:/.test(src) ? absUrl(src, base) : null;
  }

  function cardPrice(card, dec) {
    for (const el of card.querySelectorAll(PRICE_CAND_SEL)) {
      if (el.closest('del,s,strike') || isOldish(el)) continue;
      const v = parsePrice(priceText(el), dec);
      if (v != null) return v;
    }
    const m = clean(card.textContent).match(PRICE_TEXT_RE);
    return m ? parsePrice(m[0], dec) : null;
  }

  function describeCard(card, anchor, accept, dec, base) {
    const anchors = (card.matches('a[href]') ? [card] : []).concat([...card.querySelectorAll('a[href]')])
      .filter((a) => accept(a.getAttribute('href')));
    if (!anchor) {
      anchor = anchors.find((a) => clean(a.textContent).length > 8) || anchors.find((a) => a.querySelector('img')) || anchors[0];
    }
    const url = anchor ? accept(anchor.getAttribute('href')) : null;
    const titleEl = card.querySelector('h2,h3,h4,h5,[itemprop="name"],[class*="title" i],[class*="name" i]');
    let title = clean(titleEl && titleEl.textContent);
    if (!title || title.length < 3) {
      title = anchors.map((a) => clean(a.getAttribute('title') || a.textContent)).sort((x, y) => y.length - x.length)[0] || '';
    }
    if (!title) { const img = card.querySelector('img[alt]'); title = clean(img && img.getAttribute('alt')); }
    return { url, title: title ? title.slice(0, 200) : null, price: cardPrice(card, dec), image: firstImage(card, base) };
  }

  function cardLinks(doc, accept, dec, base) {
    const anchors = [...doc.querySelectorAll('a[href]')];
    const countMemo = new Map();
    const pricedMemo = new Map();
    const distinct = (el) => {
      if (countMemo.has(el)) return countMemo.get(el);
      const s = new Set();
      const list = el.matches('a[href]') ? [el] : [];
      for (const a of list.concat([...el.querySelectorAll('a[href]')])) {
        const u = accept(a.getAttribute('href'));
        if (u) { s.add(u); if (s.size > 3) break; }
      }
      countMemo.set(el, s.size);
      return s.size;
    };
    const priced = (el) => {
      if (pricedMemo.has(el)) return pricedMemo.get(el);
      let r = false;
      const t = el.textContent || '';
      if (t.length < 2500 && /\d/.test(t)) {
        r = PRICE_TEXT_RE.test(t) ||
          [...el.querySelectorAll(PRICE_CAND_SEL)].some((p) => /\d/.test(p.textContent) && !isOldish(p));
      }
      pricedMemo.set(el, r);
      return r;
    };

    const cards = [];
    const seen = new Set();
    for (const a of anchors) {
      if (!accept(a.getAttribute('href'))) continue;
      let el = a;
      let card = null;
      for (let i = 0; i < 8 && el && el !== doc.body && el !== doc.documentElement; i++) {
        if (distinct(el) > 3) break;
        if (priced(el)) { card = el; break; }
        el = el.parentElement;
      }
      if (!card || seen.has(card) || isNoise(card, NOISE_LIST)) continue;
      seen.add(card);
      cards.push(card);
    }
    if (!cards.length) return [];

    const sig = (c) => {
      const p = c.parentElement;
      return c.tagName + '.' + (stableClasses(c)[0] || '') + '<' + (p ? p.tagName + '.' + (stableClasses(p)[0] || '') : '');
    };
    const groups = new Map();
    for (const c of cards) {
      const k = sig(c);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(c);
    }
    const sorted = [...groups.values()].sort((a, b) => b.length - a.length);
    const top = sorted[0].length;
    const keep = top >= 3 ? sorted.filter((g) => g.length >= Math.max(3, top * 0.25)) : sorted;
    const chosen = new Set(keep.flat());
    return cards.filter((c) => chosen.has(c)).map((c) => describeCard(c, null, accept, dec, base)).filter((x) => x.url);
  }

  function patternLinks(doc, accept) {
    const groups = new Map();
    for (const a of doc.querySelectorAll('a[href]')) {
      if (a.closest('header,footer,nav')) continue;
      const u = accept(a.getAttribute('href'));
      if (!u) continue;
      let path = '';
      try { path = new URL(u).pathname; } catch (e) { continue; }
      if (!PRODUCT_PATH_RE.test(path)) continue;
      const segs = path.split('/').filter(Boolean);
      const k = segs.length + ':' + (segs.length > 1 ? segs[0] : '');
      if (!groups.has(k)) groups.set(k, new Map());
      const g = groups.get(k);
      if (!g.has(u)) g.set(u, { url: u, title: clean(a.getAttribute('title') || a.textContent).slice(0, 200) || null, price: null, image: null });
    }
    const best = [...groups.values()].sort((a, b) => b.size - a.size)[0];
    return best && best.size >= 3 ? [...best.values()] : [];
  }

  function structuredLinks(doc, accept, base) {
    const out = [];
    for (const n of readJsonLd(doc)) {
      if (typeIs(n, 'ItemList', 'OfferCatalog')) {
        for (const it of [].concat(n.itemListElement || [])) {
          if (!it) continue;
          const item = it.item || it;
          const href = typeof item === 'string' ? item : item.url || item['@id'] || it.url;
          const u = accept(href);
          if (u) {
            const offer = one(item.offers) || {};
            out.push({ url: u, title: clean(item.name || it.name) || null,
              price: parseMachinePrice(offer.price != null ? offer.price : offer.lowPrice), image: imageOf(item.image, base) });
          }
        }
      } else if (typeIs(n, 'Product') && n.url) {
        const u = accept(n.url);
        const offer = one(n.offers) || {};
        if (u) out.push({ url: u, title: clean(n.name) || null, price: parseMachinePrice(offer.price != null ? offer.price : offer.lowPrice), image: imageOf(n.image, base) });
      }
    }
    return out;
  }

  function findProductLinks(doc, opts) {
    opts = opts || {};
    const base = baseOf(doc, opts);
    const dec = opts.decimal || 'auto';
    const sel = opts.selectors || {};
    const accept = makeAccept(base, opts);
    const results = new Map();
    const add = (it) => {
      if (!it || !it.url) return;
      const prev = results.get(it.url);
      if (!prev) results.set(it.url, { url: it.url, title: it.title || null, price: it.price != null ? it.price : null, image: it.image || null });
      else {
        prev.title = prev.title || it.title || null;
        if (prev.price == null) prev.price = it.price != null ? it.price : null;
        prev.image = prev.image || it.image || null;
      }
    };
    let method = null;

    if (sel.productLink) {
      let els = [];
      try { els = [...doc.querySelectorAll(sel.productLink)]; } catch (e) { els = []; }
      for (const el of els) {
        const a = el.matches('a[href]') ? el : el.closest('a[href]') || el.querySelector('a[href]');
        if (!a || !accept(a.getAttribute('href'))) continue;
        let card = a;
        for (let i = 0; i < 6 && card.parentElement; i++) {
          if (card.parentElement.querySelectorAll('a[href]').length > 6) break;
          card = card.parentElement;
        }
        add(describeCard(card, a, accept, dec, base));
      }
      if (results.size) method = 'selector';
    }

    if (!method) {
      const fromLd = structuredLinks(doc, accept, base);
      const fromCards = cardLinks(doc, accept, dec, base);
      fromCards.forEach(add);
      fromLd.forEach(add);
      if (results.size) method = fromCards.length >= fromLd.length ? 'cards' : 'structured';
    }

    if (!method) {
      patternLinks(doc, accept).forEach(add);
      if (results.size) method = 'pattern';
    }

    return { links: [...results.values()], method, nextUrl: findNextPage(doc, opts) };
  }

  /* ------------------------------------------------------------------ */
  /* Pagination                                                          */
  /* ------------------------------------------------------------------ */

  const NEXT_RE = /^(next|next page|sledeć|sledec|следећ|naredn|наредн|sljedeć|sljedec|dalje|даље|weiter|nächste|suivant|siguiente|successiv|następn|következő|další|›|»|→|>|>>)/i;
  const PAGE_PARAMS = ['page', 'p', 'pg', 'strana', 'stranica', 'pagenumber', 'currentpage', 'pagina', 'seite', 'page_number'];

  function pageNumber(u) {
    try {
      const x = new URL(u);
      for (const [k, v] of x.searchParams) {
        if (PAGE_PARAMS.includes(k.toLowerCase()) && /^\d+$/.test(v)) return { n: +v, key: 'q:' + k + ':' + x.pathname };
      }
      const m = x.pathname.match(/^(.*?)[/-](?:page|strana|stranica|p)[/-]?(\d+)\/?$/i);
      if (m) return { n: +m[2], key: 'p:' + m[1] };
      return { n: 1, key: 'q:*:' + x.pathname, implicit: true, path: x.pathname.replace(/\/+$/, '') };
    } catch (e) { return null; }
  }

  function findNextPage(doc, opts) {
    opts = opts || {};
    const base = baseOf(doc, opts);
    const cur = normalizeUrl(base);
    const ok = (href) => {
      if (!href || /^(javascript:|#)/i.test(String(href).trim())) return null;
      const n = normalizeUrl(absUrl(href, base));
      return n && n !== cur ? n : null;
    };
    const sel = (opts.selectors || {}).nextPage;
    if (sel) {
      try {
        const el = doc.querySelector(sel);
        const a = el && (el.closest('a[href]') || el.querySelector('a[href]'));
        const u = a && ok(a.getAttribute('href'));
        if (u) return u;
      } catch (e) { /* invalid selector */ }
    }
    for (const q of ['link[rel~="next" i][href]', 'a[rel~="next" i][href]']) {
      const el = doc.querySelector(q);
      const u = el && ok(el.getAttribute('href'));
      if (u) return u;
    }
    const disabled = (a) => a.getAttribute('aria-disabled') === 'true' || /disabled/i.test(classOf(a)) || /disabled/i.test(classOf(a.parentElement));
    const inPager = (a) => !!a.closest('[class*="pag" i],[id*="pag" i],[aria-label*="pag" i],[class*="pager" i],[class*="strana" i],nav');
    let fallback = null;
    const anchors = [...doc.querySelectorAll('a[href]')];
    for (const a of anchors) {
      if (disabled(a)) continue;
      const label = clean([a.getAttribute('aria-label'), a.getAttribute('title'), a.textContent].filter(Boolean).join(' '));
      const byText = label.length <= 24 && NEXT_RE.test(label);
      const byClass = /(^|[-_\s])next([-_\s]|$)/i.test(classOf(a)) || /(^|[-_\s])next([-_\s]|$)/i.test(classOf(a.parentElement));
      if (!byText && !byClass) continue;
      const u = ok(a.getAttribute('href'));
      if (!u) continue;
      if (inPager(a)) return u;
      fallback = fallback || u;
    }
    if (fallback) return fallback;

    const cp = pageNumber(base);
    if (cp) {
      for (const pass of [true, false]) {
        for (const a of anchors) {
          if (pass && !inPager(a)) continue;
          const u = ok(a.getAttribute('href'));
          if (!u) continue;
          const np = pageNumber(u);
          if (!np || np.n !== cp.n + 1) continue;
          if (cp.implicit) {
            let p = '';
            try { p = new URL(u).pathname.replace(/\/+$/, ''); } catch (e) { continue; }
            if (np.key.startsWith('q:') ? np.key.endsWith(':' + new URL(base).pathname) : p.startsWith(cp.path)) return u;
          } else if (np.key === cp.key) return u;
        }
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Live-page helpers                                                   */
  /* ------------------------------------------------------------------ */

  const LOAD_MORE_RE = /^(load more|show more|view more|more products|see more|učitaj još|ucitaj jos|učitaj više|prikaži još|prikazi jos|prikaži više|još proizvoda|vidi još|учитај још|прикажи још|прикажи више|mehr laden|mehr anzeigen|weitere|voir plus|afficher plus|ver más|cargar más|mostra altri|pokaż więcej)/i;

  /** Scrolls and presses "load more" until the page stops growing. */
  async function autoLoadMore(o) {
    o = o || {};
    const maxRounds = o.maxRounds || 15;
    const wait = o.wait || 900;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let lastH = 0;
    let lastN = 0;
    let stable = 0;
    for (let i = 0; i < maxRounds && stable < 2; i++) {
      window.scrollTo(0, document.documentElement.scrollHeight);
      await sleep(wait);
      const btn = [...document.querySelectorAll('button, [role="button"], a:not([href]), a[href^="#"], a[href^="javascript"]')]
        .find((b) => LOAD_MORE_RE.test(clean(b.textContent)) && b.offsetParent !== null && !b.disabled);
      if (btn) { btn.click(); await sleep(wait * 1.5); }
      const h = document.documentElement.scrollHeight;
      const n = document.querySelectorAll('a[href]').length;
      stable = h === lastH && n === lastN ? stable + 1 : 0;
      lastH = h;
      lastN = n;
    }
    window.scrollTo(0, 0);
    return document.querySelectorAll('a[href]').length;
  }

  function looksBlocked(doc) {
    const title = clean(doc.title).toLowerCase();
    if (/just a moment|attention required|access denied|are you a robot|verify you are human|captcha|pardon our interruption|request blocked|security check/.test(title)) return true;
    return !!doc.querySelector('#challenge-form, #cf-challenge-running, .cf-browser-verification, [class*="captcha" i] iframe, iframe[src*="captcha"], #px-captcha');
  }

  function pageInfo(doc, opts) {
    opts = opts || {};
    const product = extractProduct(doc, opts);
    const list = findProductLinks(doc, opts);
    const h1 = doc.querySelector('h1');
    return {
      url: baseOf(doc, opts),
      hostname: hostOf(baseOf(doc, opts)),
      siteName: metaContent(doc, ['og:site_name', 'application-name']),
      heading: clean(h1 && h1.textContent).slice(0, 120) || null,
      title: clean(doc.title).slice(0, 200),
      product,
      links: list.links,
      linkMethod: list.method,
      nextUrl: list.nextUrl,
      blocked: looksBlocked(doc),
    };
  }

  root.PriceTrackerExtract = {
    version: 1,
    parsePrice, parseMachinePrice, detectCurrency, normalizeUrl, hostMatches, stableClasses,
    extractProduct, findProductLinks, findNextPage, pageInfo, autoLoadMore, looksBlocked,
    isOldish, PRICE_CAND_SEL,
  };
})(typeof self !== 'undefined' ? self : this);
