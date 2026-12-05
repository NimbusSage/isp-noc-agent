'use strict';
// Team dashboard: a static shell plus this file. It holds no data and no secret. Every value
// comes from /api/v1 as the signed-in person: a session cookie when the hub has Google sign-in
// configured, or the personal team token a reader pastes in on an install without it. Nothing is
// ever rendered as HTML, and a token never leaves sessionStorage.

const TOKEN_KEY = 'noc.team.token';
const REFRESH_MS = 30000;
const RANK = { viewer: 1, tech: 2, lead: 3 };

const SIGNIN_ERRORS = {
  state: 'That sign-in could not be verified (it expired or came from another browser). Start again.',
  expired: 'The sign-in timed out before it finished. Start again.',
  denied: 'The Google account was not allowed in. Use your company account.',
  exchange: 'The hub could not finish the sign-in with Google. Try again, and check the hub log if it repeats.',
  claims: 'Your Google account could not be verified for this hub. Use your company account.',
  code: 'That sign-in link was incomplete. Start again.',
  start: 'The hub could not start the sign-in. Check its configuration.',
};

let mode = 'session';   // 'session' (Google) or 'token' (an install without sign-in)
let token = '';         // only in token mode
let who = null;         // the /api/v1/session payload
let timer = null;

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

function can(min) {
  return (RANK[who && who.role] || 0) >= RANK[min];
}

async function api(pathname, options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  else if (method !== 'GET') headers['X-NOC-Session'] = '1';
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(pathname, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    cache: 'no-store',
    credentials: token ? 'omit' : 'same-origin',
  });
  let payload = null;
  try { payload = await res.json(); } catch (_) { payload = null; }
  if (res.status === 401) {
    if (mode === 'session') return signInAgain();
    signOut('That token was refused. Issue a new one with: python3 scripts/team.py token issue <handle>');
    throw new Error('unauthorized');
  }
  if (res.status === 403 && payload && payload.error === 'not_registered') {
    guestView();
    throw new Error('not_registered');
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

function signInAgain() {
  token = '';
  if (timer) { clearInterval(timer); timer = null; }
  location.assign('/auth/login?next=%2Fui%2F');
  throw new Error('unauthorized');
}

function signOut(message) {
  token = '';
  who = null;
  try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) { /* private mode */ }
  if (timer) { clearInterval(timer); timer = null; }
  show($('dash'), false);
  show($('guest'), false);
  show($('signin'), true);
  show($('refresh'), false);
  show($('signout'), false);
  show($('identity'), false);
  show($('signin-google'), mode === 'session');
  show($('signin-token'), mode === 'token');
  $('token').value = '';
  $('signin-error').textContent = message || '';
  show($('signin-error'), Boolean(message));
  setStatus('');
}

function renderState(payload) {
  const queue = payload.queue || {};
  const breaker = payload.breaker || {};

  fillFacts($('service-facts'), [
    ['You', who.handle + ' (' + who.role + ')'],
    ['Service', text(payload.service)],
    ['Registered', text(who.name, '(no name in the roster)')],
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
  const me = who ? who.handle : '';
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
    if (can('tech') && (holder === me || who.role === 'lead')) {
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
  if (!who || !who.registered) return;
  try {
    const payload = await api('/api/v1/state');
    renderState(payload);
    await loadClaims();
    if (can('lead')) {
      await loadMembers();
      await loadTokens();
    }
    setStatus('Updated ' + new Date().toLocaleTimeString() + ' · every ' + (REFRESH_MS / 1000) + 's');
  } catch (err) {
    if (err && (err.message === 'unauthorized' || err.message === 'not_registered')) return;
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
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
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
    if (err.message !== 'unauthorized' && err.message !== 'not_registered') setStatus('Handoff draft failed: ' + err.message);
  } finally {
    button.disabled = false;
  }
}

async function loadMembers() {
  const payload = await api('/api/v1/members');
  const body = $('members-body');
  body.replaceChildren();
  for (const member of payload.members || []) {
    const row = document.createElement('tr');
    for (const value of [text(member.handle), text(member.name), text(member.role),
      member.email ? member.email : '—', member.active ? 'active' : 'disabled']) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.appendChild(cell);
    }
    body.appendChild(row);
  }
}

async function loadTokens() {
  const payload = await api('/api/v1/tokens');
  const rows = (payload.tokens || []).filter((t) => t.state !== 'revoked');
  const body = $('tokens-body');
  body.replaceChildren();
  for (const record of rows) {
    const row = document.createElement('tr');
    for (const value of [text(record.id), text(record.handle), text(record.state),
      text(record.expires_at).slice(0, 10), text(record.label, '')]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.appendChild(cell);
    }
    const actions = document.createElement('td');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'link';
    btn.textContent = 'revoke';
    btn.addEventListener('click', () => revokeToken(record.id));
    actions.appendChild(btn);
    row.appendChild(actions);
    body.appendChild(row);
  }
  show($('tokens-empty'), rows.length === 0);
}

async function issueToken() {
  const handle = $('token-handle').value.trim().toLowerCase();
  const label = $('token-label').value.trim();
  $('token-error').hidden = true;
  show($('token-once'), false);
  if (!handle) {
    $('token-error').textContent = 'A handle is required.';
    $('token-error').hidden = false;
    return;
  }
  try {
    const payload = await api('/api/v1/tokens', { method: 'POST', body: { handle, label } });
    $('token-value').textContent = payload.token;
    $('token-handle').value = '';
    $('token-label').value = '';
    show($('token-once'), true);
    await loadTokens();
    setStatus('Issued a token for ' + payload.handle + ' — give it to them over the channel a lead uses for secrets.');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('token-error').textContent = err.message === 'token issue failed'
      ? 'The roster refused it: check that the handle exists and is active.'
      : 'Issue failed: ' + err.message;
    $('token-error').hidden = false;
  }
}

async function revokeToken(id) {
  if (!confirm('Revoke token ' + id + '? It stops working on the next call.')) return;
  try {
    await api('/api/v1/tokens/' + encodeURIComponent(id), { method: 'DELETE' });
    await loadTokens();
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('token-error').textContent = 'Revoke failed: ' + err.message;
    $('token-error').hidden = false;
  }
}

function showDash() {
  show($('signin'), false);
  show($('guest'), false);
  show($('dash'), true);
  show($('refresh'), true);
  show($('signout'), true);
  show($('identity'), true);
  show($('claim-row'), can('tech'));
  show($('handoff-card'), can('tech'));
  show($('lead-card'), can('lead'));
}

function guestView() {
  if (timer) { clearInterval(timer); timer = null; }
  show($('dash'), false);
  show($('signin'), false);
  show($('guest'), true);
  show($('refresh'), false);
  show($('signout'), true);
  show($('identity'), true);
  $('identity').textContent = (who.email || 'signed in') + ' · guest';
  fillFacts($('guest-facts'), [
    ['Signed in as', text(who.email, 'unknown')],
    ['Service', text(who.service, 'noc-agent')],
    ['Status', who.service_ok ? 'up' : 'down', who.service_ok ? 'badge good' : 'badge bad'],
  ]);
  setStatus('Not on the roster: the hub shows this account no team state.');
}

function renderSession() {
  if (!who.registered) return guestView();
  showDash();
  $('identity').textContent = (who.name ? who.name + ' · ' : '') + who.handle + ' · ' + who.role;
  refresh();
  if (timer) clearInterval(timer);
  timer = setInterval(() => { if (who && who.registered) refresh(); }, REFRESH_MS);
}

function startToken(value) {
  mode = 'token';
  token = value;
  try { sessionStorage.setItem(TOKEN_KEY, token); } catch (_) { /* private mode: this tab only anyway */ }
  $('signin-error').hidden = true;
  show($('signin'), false);
  show($('identity'), true);
  $('identity').textContent = 'token in this tab';
  show($('signout'), true);
  show($('refresh'), true);
  return api('/api/v1/session').then((payload) => {
    who = {
      oauth: false, registered: true, role: payload.role, handle: payload.handle,
      name: payload.name, email: payload.email || '',
    };
    showDash();
    $('identity').textContent = (who.name ? who.name + ' · ' : '') + who.handle + ' · ' + who.role;
    refresh();
    if (timer) clearInterval(timer);
    timer = setInterval(() => { if (token) refresh(); }, REFRESH_MS);
  }).catch(() => { /* api() already signed us out or redirected */ });
}

function signInWithToken() {
  const value = $('token').value.trim();
  if (!value) {
    $('signin-error').textContent = 'Paste your token first.';
    $('signin-error').hidden = false;
    return;
  }
  startToken(value);
}

/** Ask what this tab is without the 401 handling in api(): on an install without sign-in the
 *  answer is 401 and that is normal, not a reason to send the browser to /auth/login (a loop). */
async function probeSession() {
  try {
    const res = await fetch('/api/v1/session', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  }
}

async function boot() {
  const params = new URLSearchParams(location.search);
  const failure = params.get('error');
  if (failure) {
    // Only the sign-in callback sends this, so sign-in is configured even though there is no
    // session: show the Google button again, not a token box that would not work here.
    mode = 'session';
    show($('signin'), true);
    show($('signin-google'), true);
    show($('signin-token'), false);
    $('signin-error').textContent = SIGNIN_ERRORS[failure] || SIGNIN_ERRORS.start;
    $('signin-error').hidden = false;
    history.replaceState(null, '', location.pathname);
    return;
  }

  const session = await probeSession();

  if (session && session.oauth) {
    mode = 'session';
    who = session;
    if (who.registered) renderSession();
    else { show($('signout'), true); guestView(); }
    return;
  }

  // No sign-in configured: the token box is the way in, exactly as before.
  mode = 'token';
  let saved = '';
  try { saved = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (_) { saved = ''; }
  if (saved) { startToken(saved); return; }
  signOut('');
}

document.addEventListener('DOMContentLoaded', () => {
  show($('signin-token'), false);
  $('signin-button').addEventListener('click', signInWithToken);
  $('token').addEventListener('keydown', (event) => { if (event.key === 'Enter') signInWithToken(); });
  $('refresh').addEventListener('click', refresh);
  $('signout').addEventListener('click', () => {
    if (mode === 'session') {
      fetch('/auth/logout', { method: 'POST', headers: { 'X-NOC-Session': '1' }, credentials: 'same-origin' })
        .catch(() => {})
        .then(() => { location.assign('/auth/login?next=%2Fui%2F'); });
      return;
    }
    signOut('');
  });
  $('claim-button').addEventListener('click', claim);
  $('claim-ticket').addEventListener('keydown', (event) => { if (event.key === 'Enter') claim(); });
  $('handoff-button').addEventListener('click', handoff);
  $('token-button').addEventListener('click', issueToken);
  $('token-handle').addEventListener('keydown', (event) => { if (event.key === 'Enter') issueToken(); });
  boot();
});
