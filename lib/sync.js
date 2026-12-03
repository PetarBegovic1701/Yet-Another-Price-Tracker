// Home-server sync, run by the background worker.
//
// Order of one sync:
//   1. "replace the server" flow, when the outbox holds the reset entry (after a local restore or wipe)
//   2. push the outbox (and screenshot images the server does not have yet)
//   3. finished check batches → the server takes a backup that includes the data pushed in step 2
//   4. pull everything after the last seen server rev
//   5. settings (chrome.storage.local, not IndexedDB): take the server's, or send ours if we changed them
//
// Config (chrome.storage.local 'server'): { url, token, enabled, connected }
// State  (chrome.storage.local 'sync'):   { rev, settingsSnapshot, replaceSince, batches[], conflicts[] }
// Status (chrome.storage.local 'syncStatus'): what the dashboard shows.

import * as db from './db.js';

const PUSH_CHUNK = 300;
const PULL_LIMIT = 1000;
const TIMEOUT_MS = 30000;
const MAX_CONFLICTS = 50;

/* ---------------- Config and state ---------------- */

export async function getConfig() {
  const { server } = await chrome.storage.local.get('server');
  return { url: '', token: '', enabled: false, connected: false, ...(server || {}) };
}

export async function saveConfig(patch) {
  const next = { ...(await getConfig()), ...patch };
  if (next.url) next.url = normalizeServerUrl(next.url);
  await chrome.storage.local.set({ server: next });
  return next;
}

export function normalizeServerUrl(u) {
  let s = String(u || '').trim();
  if (s && !/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s.replace(/\/+$/, '');
}

/** Host permission pattern for the server URL, e.g. https://host.tailnet.ts.net/* */
export function serverOrigin(u) {
  try { const x = new URL(normalizeServerUrl(u)); return `${x.protocol}//${x.hostname}/*`; } catch { return null; }
}

async function getState() {
  const { sync } = await chrome.storage.local.get('sync');
  return { rev: 0, settingsSnapshot: null, replaceSince: null, batches: [], conflicts: [], ...(sync || {}) };
}

async function setState(patch) {
  const next = { ...(await getState()), ...patch };
  await chrome.storage.local.set({ sync: next });
  return next;
}

async function setStatus(patch) {
  const { syncStatus } = await chrome.storage.local.get('syncStatus');
  await chrome.storage.local.set({ syncStatus: { ...(syncStatus || {}), ...patch } });
}

/** What the dashboard shows. */
export async function status() {
  const [config, state, { syncStatus }] = await Promise.all([getConfig(), getState(), chrome.storage.local.get('syncStatus')]);
  return {
    config: { url: config.url, enabled: config.enabled, connected: config.connected, hasToken: !!config.token },
    pending: await db.outboxCount(),
    rev: state.rev,
    batchesWaiting: state.batches.length,
    conflicts: state.conflicts,
    replacing: state.replaceSince != null,
    running: !!running,
    ...(syncStatus || {}),
  };
}

/* ---------------- HTTP ---------------- */

async function api(config, path, { method = 'GET', body, raw, type } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(config.url + path, {
      method,
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(raw ? { 'Content-Type': type } : {}),
      },
      body: raw || (body !== undefined ? JSON.stringify(body) : undefined),
      signal: ctrl.signal,
      cache: 'no-store',
      credentials: 'omit',
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) {
      const err = new Error((json && json.error) || `The server answered HTTP ${res.status}.`);
      err.status = res.status;
      throw err;
    }
    return json;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('The server did not answer in time.');
    if (e instanceof TypeError) throw new Error(`Can't reach the server (${e.message}). Is Tailscale connected?`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Checks a URL and token without saving them. */
export async function test(url, token) {
  const config = { url: normalizeServerUrl(url), token };
  const health = await api(config, '/api/health');
  const summary = await api(config, '/api/summary');
  return { ok: !!(health && health.ok), summary };
}

/* ---------------- Push ---------------- */

/** The record to send: without local-only fields. Screenshots go without their image. */
function outgoing(store, rec) {
  if (!rec) return null;
  const { _rev, blob, remoteImage, ...rest } = rec;
  if (store === 'shots' && blob) { rest.size = rest.size || blob.size; rest.type = rest.type || blob.type; }
  return rest;
}

async function uploadImage(config, shotId) {
  const shot = await db.get('shots', shotId);
  if (!shot || !shot.blob) return false;
  await api(config, `/api/shots/${encodeURIComponent(shotId)}/image`, { method: 'PUT', raw: shot.blob, type: shot.blob.type || 'image/jpeg' });
  return true;
}

/** Sends the outbox in chunks. force: the replace flow (our records win over server deletes). */
async function pushAll(config, { force = false } = {}) {
  let pushed = 0;
  const conflicts = [];
  for (let guard = 0; guard < 10000; guard++) {
    const entries = (await db.outbox(PUSH_CHUNK + 1)).filter((e) => e.k !== db.OUTBOX_RESET).slice(0, PUSH_CHUNK);
    if (!entries.length) break;
    const sent = [];
    for (const entry of entries) {
      const rec = await db.get(entry.store, entry.key);
      sent.push({
        entry,
        change: {
          table: entry.store, id: entry.key,
          rev: rec && Number.isFinite(rec._rev) ? rec._rev : null,
          fields: entry.f || '*',
          data: outgoing(entry.store, rec),
        },
      });
    }
    const { results } = await api(config, '/api/sync', { method: 'POST', body: { changes: sent.map((s) => s.change), force } });
    // Images after their records exist on the server, before the outbox entries are cleared:
    // if an upload fails, the entry stays and the image is tried again next time.
    const failedImages = new Set();
    for (let i = 0; i < sent.length; i++) {
      const r = results[i];
      if (sent[i].entry.store === 'shots' && r && (r.status === 'ok' || r.status === 'merged') && !r.hasImage && sent[i].change.data) {
        try { await uploadImage(config, sent[i].entry.key); } catch (e) { failedImages.add(i); console.warn('Screenshot upload failed', e); }
      }
    }
    const keep = sent.filter((_, i) => !failedImages.has(i));
    conflicts.push(...(await db.ackPushed(keep, results.filter((_, i) => !failedImages.has(i)))));
    pushed += keep.length;
    if (failedImages.size === sent.length) break; // nothing moved; try again next sync
  }
  return { pushed, conflicts };
}

/* ---------------- Settings ---------------- */

async function syncSettings(config, state, remote) {
  const local = (await chrome.storage.local.get('settings')).settings || null;
  const localJson = JSON.stringify(local);
  const dirty = local && localJson !== state.settingsSnapshot;
  if (remote && !dirty) {
    // Server is newer and we have no local change: take it.
    const { id, _rev, ...settings } = remote;
    await chrome.storage.local.set({ settings });
    return { settingsSnapshot: JSON.stringify(settings), applied: true };
  }
  if (dirty) {
    const { results } = await api(config, '/api/sync', {
      method: 'POST', body: { changes: [{ table: 'settings', id: 'settings', rev: null, fields: '*', data: local }] },
    });
    if (results[0] && results[0].status !== 'conflict') return { settingsSnapshot: localJson, pushed: true };
  }
  return {};
}

/* ---------------- Pull ---------------- */

async function fetchImage(config, id) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${config.url}/api/shots/${encodeURIComponent(id)}/image`, {
      headers: { Authorization: `Bearer ${config.token}` }, signal: ctrl.signal, credentials: 'omit',
    });
    return res.ok ? await res.blob() : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

async function pullAll(config, state) {
  let rev = state.rev || 0;
  let applied = 0;
  let remoteSettings = null;
  const failed = [];
  for (let guard = 0; guard < 100000; guard++) {
    const page = await api(config, `/api/sync?since=${rev}&limit=${PULL_LIMIT}`);
    const changes = [];
    for (const c of page.changes) {
      if (c.table === 'settings') { if (!c.deleted) remoteSettings = { ...c.data, _rev: c.rev }; continue; }
      if (c.table === 'shots' && !c.deleted && c.hasImage) {
        const local = await db.get('shots', c.id);
        if (!local || !local.blob) c.blob = await fetchImage(config, c.id);
      }
      changes.push(c);
    }
    const r = await db.applyRemote(changes);
    applied += r.applied;
    failed.push(...r.failed);
    rev = page.rev;
    await setState({ rev });
    if (!page.more) break;
  }
  return { rev, applied, failed, remoteSettings };
}

/* ---------------- Batches ---------------- */

/** Called when a check run ends. Sent on the next sync, after the data. */
export async function queueBatch(run) {
  const config = await getConfig();
  if (!config.enabled || !config.connected) return;
  const state = await getState();
  const b = {
    id: run.id, reason: run.reason || null, startedAt: run.startedAt, finishedAt: run.finishedAt,
    summary: {
      total: run.total, done: run.done, ok: run.ok, errors: run.errors, changes: run.changes,
      drops: run.drops, rises: run.rises, added: run.added, stopped: !!run.stopped, full: !!run.full,
    },
  };
  await setState({ batches: [...state.batches.filter((x) => x.id !== b.id), b].slice(-50) });
}

async function sendBatches(config, state) {
  let sent = 0;
  const left = [];
  for (const b of state.batches) {
    try {
      await api(config, `/api/batches/${encodeURIComponent(b.id)}/finish`, { method: 'POST', body: { ...b, source: 'extension' } });
      sent++;
    } catch (e) {
      left.push(b);
      console.warn('Batch report failed', e);
    }
  }
  await setState({ batches: left });
  return sent;
}

/* ---------------- One sync ---------------- */

let running = null;

/** Syncs when enabled and the last attempt is older than `minMs`. */
export async function syncIfDue(reason, minMs = 4 * 60e3) {
  const config = await getConfig();
  if (!config.enabled || !config.connected) return null;
  const { syncStatus } = await chrome.storage.local.get('syncStatus');
  if (syncStatus && syncStatus.lastTryAt && Date.now() - syncStatus.lastTryAt < minMs) return null;
  return syncNow(reason);
}

/** Runs a sync (or joins the one in progress). Never throws; the result says what happened. */
export function syncNow(reason = 'manual') {
  if (!running) running = runSync(reason).finally(() => { running = null; });
  return running;
}

async function runSync(reason) {
  const config = await getConfig();
  if (!config.enabled || !config.connected || !config.url || !config.token) return { ok: false, skipped: true };
  const started = Date.now();
  await setStatus({ syncing: true, startedAt: started });
  // Chrome stops an idle service worker after ~30 s, and fetch() alone does not count as activity.
  // An extension API call every 20 s keeps it alive during a long first sync. (Interrupted syncs
  // resume anyway: the outbox, the pull position and the replace state are all saved as they go.)
  const keepAlive = setInterval(() => { try { chrome.runtime.getPlatformInfo(); } catch { /* not in a worker */ } }, 20e3);
  try {
    let state = await getState();
    const out = { pushed: 0, pulled: 0, conflicts: [], replaced: false };

    // 1. Replace the server with this browser's data.
    const first = (await db.outbox(1))[0];
    if ((first && first.k === db.OUTBOX_RESET) || state.replaceSince != null) {
      if (state.replaceSince == null) {
        const { since } = await api(config, '/api/sync/replace/start', { method: 'POST', body: {} });
        state = await setState({ replaceSince: since, settingsSnapshot: null });
        await db.markAll();
      }
      const r = await pushAll(config, { force: true });
      out.pushed += r.pushed;
      out.conflicts.push(...r.conflicts);
      await api(config, '/api/sync/replace/finish', { method: 'POST', body: { since: state.replaceSince } });
      state = await setState({ replaceSince: null });
      out.replaced = true;
    }

    // 2. Local changes.
    const r = await pushAll(config);
    out.pushed += r.pushed;
    out.conflicts.push(...r.conflicts);

    // 3. Batches, right after the data they describe.
    state = await getState();
    out.batches = await sendBatches(config, state);
    // 4. Server changes.
    state = await getState();
    const p = await pullAll(config, state);
    out.pulled = p.applied;
    // 5. Settings (the pull brought the server's copy, if it changed).
    state = await getState();
    const s = await syncSettings(config, state, p.remoteSettings);
    if (s.settingsSnapshot !== undefined) state = await setState({ settingsSnapshot: s.settingsSnapshot });
    out.settings = s.applied ? 'downloaded' : s.pushed ? 'uploaded' : null;

    const conflicts = [...out.conflicts, ...p.failed.map((f) => ({ ...f, status: 'conflict', reason: f.error, t: Date.now(), local: true }))];
    if (conflicts.length) await setState({ conflicts: [...state.conflicts, ...conflicts].slice(-MAX_CONFLICTS) });

    await setStatus({
      syncing: false, lastOkAt: Date.now(), lastError: null, lastReason: reason,
      lastResult: { pushed: out.pushed, pulled: out.pulled, batches: out.batches, replaced: out.replaced, settings: out.settings, conflicts: conflicts.length },
      tookMs: Date.now() - started,
    });
    return { ok: true, ...out };
  } catch (e) {
    console.warn('Sync failed', e);
    await setStatus({ syncing: false, lastError: e.message, lastErrorAt: Date.now(), lastReason: reason });
    return { ok: false, error: e.message };
  } finally {
    clearInterval(keepAlive);
    await setStatus({ lastTryAt: Date.now() });
  }
}

/**
 * First connection of this browser to a server.
 *   merge     send everything from here (it wins where both have a record), then take the rest
 *   upload    the server's data becomes exactly this browser's data
 *   download  this browser's data becomes exactly the server's data
 */
export async function connect(mode) {
  const config = await getConfig();
  if (!config.url || !config.token) throw new Error('Enter the server URL and token first.');
  await test(config.url, config.token);
  await setState({ rev: 0, settingsSnapshot: null, replaceSince: null, batches: [], conflicts: [] });
  if (mode === 'merge') {
    await db.markAll();
  } else if (mode === 'upload') {
    await db.requestFullUpload();
  } else if (mode === 'download') {
    await db.clearLocal();
    // No local settings change to push: the server's settings are taken.
    await setState({ settingsSnapshot: JSON.stringify((await chrome.storage.local.get('settings')).settings || null) });
  } else {
    throw new Error('Unknown mode.');
  }
  await saveConfig({ enabled: true, connected: true });
  return syncNow('connect');
}

/** Stops syncing. Local data stays; the next connect starts from scratch. */
export async function disconnect() {
  await saveConfig({ enabled: false, connected: false });
  await setState({ rev: 0, replaceSince: null, batches: [] });
  await setStatus({ lastError: null });
}

export async function clearConflicts() {
  await setState({ conflicts: [] });
}
