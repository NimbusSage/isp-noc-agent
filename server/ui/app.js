'use strict';
// Team dashboard: a static shell plus this file. It holds no data and no secret; every value
// comes from /api/v1 with the personal team token the reader pastes in. The token lives in
// sessionStorage (this tab only) and is sent as a bearer credential, never in a URL or a cookie.

const TOKEN_KEY = 'noc.team.token';
const REFRESH_MS = 30000;

let token = '';
let timer = null;
let state = null;

const $ = (id) => document.getElementById(id);

function text(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback === undefined ? '—' : fallback;
  return String(value);
}

function fact(term, value, cls) {
  const dt = document.createElement('dt');
  dt.textContent = term;
  const dd = document.createElement('dd');
  if (cls) {
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = value;
    dd.appendChild(span);
  } else {
    dd.textContent = value;
  }
  const frag = document.createDocumentFragment();
  frag.append(dt, dd);
  return frag;
}

function fillFacts(node, rows) {
  node.replaceChildren();
  for (const [term, value, cls] of rows) node.appendChild(fact(term, value, cls));
}

function show(node, visible) {
  node.hidden = !visible;
}

async function api(pathname, options) {
  const opts = Object.assign({ method: 'GET' }, options || {});
  const headers = { Authorization: 'Bearer ' + token };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(pathname, {
    method: opts.method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    cache: 'no-store',
    credentials: 'omit',
  });
  let payload = null;
  try { payload = await res.json(); } catch (_) { payload = null; }
  if (res.status === 401) {
    signOut('That token was refused. Issue a new one with: python3 scripts/team.py token issue <handle>');
    throw new Error('unauthorized');
  }
  if (!res.ok) {
    const err = new Error((payload && payload.error) || ('HTTP ' + res.status));
    err.status = res.status;
    err.payload = payload;
    throw err;
  }
  return payload || {};
}

function setStatus(message) {
  $('status').textContent = message || '';
}

function signOut(message) {
  token = '';
  state = null;
  try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) { /* private mode */ }
  if (timer) { clearInterval(timer); timer = null; }
  show($('dash'), false);
  show($('signin'), true);
  show($('refresh'), false);
  show($('signout'), false);
  show($('identity'), false);
  $('token').value = '';
  $('signin-error').textContent = message || '';
  show($('signin-error'), Boolean(message));
  setStatus('');
}

function signedIn(who) {
  show($('signin'), false);
  show($('dash'), true);
  show($('refresh'), true);
  show($('signout'), true);
  show($('identity'), true);
  $('identity').textContent = who.name
    ? who.name + ' · ' + who.handle + ' · ' + who.role
    : who.handle + ' · ' + who.role;
}

function renderState(payload) {
  state = payload;
  const who = payload.whoami || {};
  const queue = payload.queue || {};
  const breaker = payload.breaker || {};

  fillFacts($('service-facts'), [
    ['You', who.handle + ' (' + who.role + ')'],
    ['Service', text(payload.service)],
    ['Registered', text(payload.whoami && payload.whoami.name, '(no name in the roster)')],
    ['Sessions', 'per-tech and private'],
  ]);
  fillFacts($('queue-facts'), [
    ['Tickets waiting', text(queue.pending, '0')],
    ['Agent running', queue.processing ? 'yes' : 'no'],
    ['Peak window', text(queue.peak_queued, '0') + ' queued'],
    ['Last run', payload.last_batch_age_s === null || payload.last_batch_age_s === undefined
      ? 'none yet'
      : Math.round(payload.last_batch_age_s / 60) + ' min ago'],
  ]);
  fillFacts($('autonomy-facts'), [
    ['Circuit breaker', breaker.open ? 'open (autonomous bounces blocked)' : 'closed',
      breaker.open ? 'badge bad' : 'badge good'],
    ['Model quota', payload.quota_paused ? 'paused' : 'running', payload.quota_paused ? 'badge bad' : 'badge good'],
  ]);
}

async function loadClaims() {
  const payload = await api('/api/v1/claims');
  const claims = Array.isArray(payload.claims) ? payload.claims : [];
  const me = state && state.whoami ? state.whoami.handle : '';
  const role = state && state.whoami ? state.whoami.role : '';
  const body = $('claims-body');
  body.replaceChildren();
  for (const claim of claims) {
    const row = document.createElement('tr');
    const id = text(claim.ticket_id, '?');
    const holder = text(claim.holder, '?');
    for (const value of [id, holder, text(claim.expires_at), text(claim.note, '')]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.appendChild(cell);
    }
    const actions = document.createElement('td');
    if (holder === me || role === 'lead') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link';
      btn.textContent = holder === me ? 'release' : 'force release';
      btn.addEventListener('click', () => release(id, holder !== me));
      actions.appendChild(btn);
    }
    row.appendChild(actions);
    body.appendChild(row);
  }
  show($('claims-empty'), claims.length === 0);
}

async function refresh() {
  if (!token) return;
  try {
    const payload = await api('/api/v1/state');
    renderState(payload);
    signedIn(payload.whoami || {});
    await loadClaims();
    setStatus('Updated ' + new Date().toLocaleTimeString() + ' · every ' + (REFRESH_MS / 1000) + 's');
  } catch (err) {
    if (err && err.message === 'unauthorized') return;
    setStatus('Could not refresh: ' + err.message);
  }
}

async function claim() {
  const ticket = $('claim-ticket').value.trim();
  const note = $('claim-note').value.trim();
  $('claim-error').hidden = true;
  if (!ticket) {
    $('claim-error').textContent = 'A ticket id is required.';
    $('claim-error').hidden = false;
    return;
  }
  try {
    await api('/api/v1/claims', { method: 'POST', body: { ticket_id: ticket, note } });
    $('claim-ticket').value = '';
    $('claim-note').value = '';
    await loadClaims();
  } catch (err) {
    const holder = err.payload && err.payload.holder;
    $('claim-error').textContent = err.status === 409
      ? 'Held by ' + (holder || 'someone else') + (err.payload && err.payload.expires_at ? ' until ' + err.payload.expires_at : '') + '.'
      : 'Claim failed: ' + err.message;
    $('claim-error').hidden = false;
  }
}

async function release(ticket, force) {
  if (force && !confirm('Release ' + ticket + ' from another holder?')) return;
  try {
    await api('/api/v1/claims/' + encodeURIComponent(ticket) + (force ? '?force=1' : ''), { method: 'DELETE' });
    await loadClaims();
  } catch (err) {
    if (err.message === 'unauthorized') return;
    $('claim-error').textContent = 'Release failed: ' + err.message;
    $('claim-error').hidden = false;
  }
}

async function handoff() {
  const button = $('handoff-button');
  button.disabled = true;
  try {
    const draft = await api('/api/v1/handoff');
    const claims = Array.isArray(draft.claims) ? draft.claims : [];
    const decisions = Array.isArray(draft.decisions) ? draft.decisions : [];
    const peaks = Array.isArray(draft.peak_queue) ? draft.peak_queue : [];
    const statuses = draft.statuses && typeof draft.statuses === 'object' ? draft.statuses : {};

    const list = (node, items, render) => {
      node.replaceChildren();
      if (items.length === 0) {
        const li = document.createElement('li');
        li.className = 'muted';
        li.textContent = 'nothing here';
        node.appendChild(li);
        return;
      }
      for (const item of items) {
        const li = document.createElement('li');
        li.textContent = render(item);
        node.appendChild(li);
      }
    };

    list($('handoff-claims'), claims, (c) =>
      'ticket ' + text(c.ticket_id, '?') + ': ' + text(c.holder, '?') + ' until ' + text(c.expires_at)
      + (c.note ? ' — ' + c.note : ''));
    $('handoff-statuses').textContent = Object.keys(statuses).length
      ? Object.keys(statuses).sort().map((k) => k + ': ' + statuses[k]).join(' · ')
      : 'no settled tickets in this window';
    list($('handoff-decisions'), decisions, (row) =>
      text(row.ts) + ' ' + text(row.kind) + ' ' + text(row.escalation_reason || row.outcome || row.status, '')
      + (row.note ? ' — ' + row.note : ''));
    list($('handoff-peak'), peaks, (item) =>
      'ticket ' + text(item.ticket_id, '?') + ' (' + text(item.tower_site, '?') + ')');

    show($('handoff'), true);
    setStatus('Handoff drafted at ' + new Date().toLocaleTimeString());
  } catch (err) {
    if (err.message !== 'unauthorized') setStatus('Handoff draft failed: ' + err.message);
  } finally {
    button.disabled = false;
  }
}

function start(tokenValue) {
  token = tokenValue;
  try { sessionStorage.setItem(TOKEN_KEY, token); } catch (_) { /* private mode: this tab only anyway */ }
  $('signin-error').hidden = true;
  if (timer) clearInterval(timer);
  refresh();
  // Guarded so a refused token cannot leave a polling loop behind after sign-out.
  timer = setInterval(() => { if (token) refresh(); }, REFRESH_MS);
}

function signIn() {
  const value = $('token').value.trim();
  if (!value) {
    $('signin-error').textContent = 'Paste your token first.';
    $('signin-error').hidden = false;
    return;
  }
  start(value);
}

document.addEventListener('DOMContentLoaded', () => {
  $('signin-button').addEventListener('click', signIn);
  $('token').addEventListener('keydown', (event) => { if (event.key === 'Enter') signIn(); });
  $('refresh').addEventListener('click', refresh);
  $('signout').addEventListener('click', () => signOut(''));
  $('claim-button').addEventListener('click', claim);
  $('claim-ticket').addEventListener('keydown', (event) => { if (event.key === 'Enter') claim(); });
  $('handoff-button').addEventListener('click', handoff);

  let saved = '';
  try { saved = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (_) { saved = ''; }
  if (saved) start(saved);
});
