// Click picker: the user clicks an element on the store page and we learn
// a CSS selector for it (price, product links, next page, ...). The
// selector is saved on the store, so every product of that store uses it.
// Needs lib/extract.js injected first.

(function () {
  'use strict';
  const X = window.PriceTrackerExtract;
  if (window.__ptPicker) window.__ptPicker.stop();

  const FIELDS = {
    productLink: { prompt: 'Click any product in the list', label: 'product links', multi: true },
    nextPage: { prompt: 'Click the "next page" button', label: 'next page' },
    price: { prompt: 'Click the current price', label: 'price', parse: true },
    oldPrice: { prompt: 'Click the old (crossed-out) price', label: 'old price', parse: true },
    title: { prompt: 'Click the product name', label: 'title' },
    stock: { prompt: 'Click the stock / availability text', label: 'stock' },
  };

  const esc = (s) => CSS.escape(s);
  const idOk = (id) => id && id.length < 40 && !/\d{3,}|^\d|[:]/.test(id);
  const firstIs = (sel, el) => { try { return document.querySelector(sel) === el; } catch (e) { return false; } };
  const count = (sel) => { try { return document.querySelectorAll(sel).length; } catch (e) { return 0; } };

  function segment(el) {
    const c = X.stableClasses(el)[0];
    let s = el.tagName.toLowerCase() + (c ? '.' + esc(c) : '');
    const p = el.parentElement;
    if (p) {
      const same = [...p.children].filter((x) => x.tagName === el.tagName);
      const sameCls = c ? same.filter((x) => x.classList.contains(c)) : same;
      if (sameCls.length > 1) s += ':nth-of-type(' + (same.indexOf(el) + 1) + ')';
    }
    return s;
  }

  /** A selector whose first match is `el`. */
  function singleSelector(el) {
    const ip = el.getAttribute('itemprop');
    if (ip) { const s = '[itemprop="' + ip + '"]'; if (firstIs(s, el)) return s; }
    if (idOk(el.id)) { const s = '#' + esc(el.id); if (firstIs(s, el)) return s; }
    for (const a of ['data-testid', 'data-test', 'data-qa', 'data-price-type', 'data-role']) {
      const v = el.getAttribute(a);
      if (v && v.length < 40) { const s = el.tagName.toLowerCase() + '[' + a + '="' + v.replace(/"/g, '\\"') + '"]'; if (firstIs(s, el)) return s; }
    }
    const cls = X.stableClasses(el);
    for (let n = 1; n <= Math.min(3, cls.length); n++) {
      const s = el.tagName.toLowerCase() + cls.slice(0, n).map((c) => '.' + esc(c)).join('');
      if (firstIs(s, el)) return s;
    }
    const segs = [];
    let e = el;
    for (let i = 0; i < 7 && e && e !== document.body; i++) {
      if (i > 0 && idOk(e.id)) { segs.unshift('#' + esc(e.id)); const s = segs.join(' > '); if (firstIs(s, el)) return s; break; }
      segs.unshift(segment(e));
      const s = segs.join(' > ');
      if (firstIs(s, el)) return s;
      e = e.parentElement;
    }
    return segs.join(' > ');
  }

  function linkSelector(a) {
    const hrefs = (sel) => {
      const set = new Set();
      let all = [];
      try { all = [...document.querySelectorAll(sel)]; } catch (e) { return { n: 0, inNav: true, has: false }; }
      let inNav = false;
      let has = false;
      for (const el of all) {
        const x = el.matches('a[href]') ? el : el.closest('a[href]');
        if (!x) continue;
        if (x === a) has = true;
        if (x.closest('header,nav,footer')) inNav = true;
        set.add(x.href.split('#')[0]);
      }
      return { n: set.size, inNav, has };
    };
    const cands = [];
    const aCls = X.stableClasses(a);
    let card = a;
    for (let i = 0; i < 6 && card.parentElement; i++) {
      card = card.parentElement;
      for (const c of X.stableClasses(card).slice(0, 2)) {
        const cardSel = card.tagName.toLowerCase() + '.' + esc(c);
        if (aCls[0]) cands.push(cardSel + ' a.' + esc(aCls[0]));
        cands.push(cardSel + ' a[href]');
      }
    }
    for (const c of aCls.slice(0, 2)) cands.unshift('a.' + esc(c));
    let best = null;
    for (const s of cands) {
      const r = hrefs(s);
      if (!r.has || r.inNav || r.n < 2) continue;
      if (!best || r.n > best.n) best = { sel: s, n: r.n };
    }
    return best ? best.sel : singleSelector(a);
  }

  function nextSelector(a) {
    if (a.matches('[rel~="next"]')) return 'a[rel~="next"]';
    const al = a.getAttribute('aria-label');
    if (al && count('a[aria-label="' + al.replace(/"/g, '\\"') + '"]') === 1) return 'a[aria-label="' + al.replace(/"/g, '\\"') + '"]';
    const nextCls = X.stableClasses(a).find((c) => /next|sled|naredn/i.test(c));
    if (nextCls) return 'a.' + esc(nextCls);
    const pCls = a.parentElement && X.stableClasses(a.parentElement).find((c) => /next|sled|naredn/i.test(c));
    if (pCls) return '.' + esc(pCls) + ' > a';
    return singleSelector(a);
  }

  /* ---------------- UI ---------------- */

  let host;
  let shadow;
  let box;
  let state;

  function ui() {
    host = document.createElement('div');
    host.setAttribute('data-pt-picker', '');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
        .bar { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); pointer-events: auto;
          background: #1c1c1a; color: #fff; border-radius: 10px; padding: 10px 12px; display: flex; gap: 10px;
          align-items: center; box-shadow: 0 6px 24px rgba(0,0,0,.3); max-width: min(680px, 94vw); }
        .bar b { font-weight: 650; }
        .sel { font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; color: #b9d7c7; max-width: 300px;
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        button { font-weight: 600; border-radius: 6px; padding: 5px 10px; border: 0; cursor: pointer; background: #3a3a36; color: #fff; }
        button.go { background: #2f9c66; }
        .box { position: fixed; pointer-events: none; outline: 2px solid #2f9c66; background: rgba(47,156,102,.12);
          border-radius: 3px; transition: all .05s; }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #2f9c66; flex: none; }
      </style>
      <div class="box" hidden></div>
      <div class="bar"><span class="dot"></span><span class="msg"></span><span class="sel"></span><span class="btns"></span></div>`;
    document.documentElement.appendChild(host);
    box = shadow.querySelector('.box');
  }

  function setBar(msg, sel, buttons) {
    shadow.querySelector('.msg').innerHTML = msg;
    shadow.querySelector('.sel').textContent = sel || '';
    const b = shadow.querySelector('.btns');
    b.innerHTML = '';
    for (const [label, fn, cls] of buttons) {
      const el = document.createElement('button');
      el.textContent = label;
      if (cls) el.className = cls;
      el.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      b.appendChild(el);
    }
  }

  const textOf = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

  function highlight(el) {
    if (!el) { box.hidden = true; return; }
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: r.left - 2 + 'px', top: r.top - 2 + 'px', width: r.width + 4 + 'px', height: r.height + 4 + 'px' });
    box.hidden = false;
  }

  let marked = [];
  function markAll(sel) {
    unmark();
    try {
      marked = [...document.querySelectorAll(sel)].slice(0, 300);
      marked.forEach((el) => { el.dataset.ptOutline = el.style.outline; el.style.outline = '2px solid #2f9c66'; });
    } catch (e) { marked = []; }
  }
  function unmark() {
    marked.forEach((el) => { el.style.outline = el.dataset.ptOutline || ''; delete el.dataset.ptOutline; });
    marked = [];
  }

  const isOurs = (e) => e.composedPath().includes(host);

  function onMove(e) {
    if (!state || state.chosen || isOurs(e)) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (el && el !== host) { state.hover = el; highlight(el); }
  }

  function block(e) {
    if (!state || isOurs(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onClick(e) {
    if (!state || isOurs(e)) return;
    block(e);
    if (state.chosen) return;
    const el = state.hover || e.target;
    choose(el);
  }

  function onKey(e) { if (e.key === 'Escape') stop(); }

  function choose(el) {
    const f = FIELDS[state.field];
    let sel;
    let info = '';
    if (state.field === 'productLink') {
      const a = el.closest('a[href]') || el.querySelector('a[href]');
      if (!a) { setBar('That is not a link. <b>Click a product name or image.</b>', '', [['Cancel', stop]]); return; }
      sel = linkSelector(a);
      const n = new Set([...document.querySelectorAll(sel)].map((x) => (x.closest('a[href]') || x).href)).size;
      info = `Found <b>${n}</b> product links.`;
      markAll(sel);
    } else if (state.field === 'nextPage') {
      const a = el.closest('a[href]');
      if (!a) { setBar('That is not a link. <b>Click the next-page arrow or number.</b>', '', [['Cancel', stop]]); return; }
      sel = nextSelector(a);
      info = 'Next page found.';
      highlight(a);
    } else {
      // Prefer the smallest element that holds the number.
      let target = el;
      if (f.parse && !/\d/.test(target.textContent)) target = target.closest('*:not(:empty)') || el;
      sel = singleSelector(target);
      const t = (target.getAttribute('content') || target.textContent || '').replace(/\s+/g, ' ').trim();
      if (f.parse) {
        const v = X.parsePrice(t);
        info = v != null ? `Reads as <b>${v.toLocaleString()}</b>${X.detectCurrency(t) ? ' ' + X.detectCurrency(t) : ''}.` : '<b>No number found here.</b> Try clicking right on the digits.';
      } else info = `Text: <b>${textOf(t.slice(0, 50))}</b>`;
      highlight(target);
    }
    state.chosen = sel;
    setBar(info, sel, [['Save', save, 'go'], ['Pick again', again], ['Cancel', stop]]);
  }

  function again() { state.chosen = null; unmark(); highlight(null); setBar(FIELDS[state.field].prompt, '', [['Cancel', stop]]); }

  async function save() {
    const f = FIELDS[state.field];
    try {
      const r = await chrome.runtime.sendMessage({ type: 'saveSelector', storeId: state.storeId, field: state.field, selector: state.chosen });
      if (r && r.error) throw new Error(r.error);
      setBar(`Saved the ${f.label} selector for <b>${textOf(state.storeName || 'this store')}</b>. Open the extension again to see the result.`, '', []);
      unmark();
      highlight(null);
      setTimeout(stop, 2600);
    } catch (err) {
      setBar('Could not save: ' + textOf(err.message), '', [['Close', stop]]);
    }
  }

  function start(field, storeId, storeName) {
    if (!FIELDS[field]) return;
    ui();
    state = { field, storeId, storeName, hover: null, chosen: null };
    setBar(FIELDS[field].prompt + ' <span style="opacity:.6">· Esc to cancel</span>', '', [['Cancel', stop]]);
    window.addEventListener('mousemove', onMove, true);
    for (const t of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick']) window.addEventListener(t, block, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKey, true);
  }

  function stop() {
    window.removeEventListener('mousemove', onMove, true);
    for (const t of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick']) window.removeEventListener(t, block, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKey, true);
    unmark();
    if (host) host.remove();
    host = null;
    state = null;
  }

  window.__ptPicker = { start, stop };
})();
