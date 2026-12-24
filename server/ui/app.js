'use strict';
// NOC Agent console. A static shell plus this file: it holds no data and no secret, and every value
// comes from /api/v1 as the signed-in person -- a session cookie when the hub has Google sign-in
// configured, or the personal team token a reader pastes in on an install without it. Nothing is
// ever rendered as HTML, a token never leaves sessionStorage, and the live view is a server-side
// stream of the decision log rather than anything the browser reads from disk.

const TOKEN_KEY = 'noc.team.token';
const REFRESH_MS = 30000;
const ACTIVITY_KEEP = 200;
const RANK = { viewer: 1, tech: 2, lead: 3 };

const SIGNIN_ERRORS = {
  state: 'That sign-in could not be verified (it expired or came from another browser). Start again.',
  expired: 'The sign-in timed out before it finished. Start again.',
  denied: 'The Google account was not allowed in. Use your company account.',
  exchange: 'The hub could not finish the sign-in with Google. Try again, and check the hub log if it repeats.',
  claims: 'Your Google account could not be verified for this hub. Use your company account.',
  code: 'That sign-in link was incomplete. Start again.',
  start: 'The hub could not start the sign-in. Check its configuration.',
  connect_email: 'You approved a different Google account than the one signed in to the hub. Start again and choose your own account.',
  connect_role: 'Only a tech or lead can connect a Google account for their pane.',
  connect_no_token: 'Google did not return offline access. Remove the hub from your Google permissions and connect again.',
  connect_scope: 'The consent did not include both Calendar and Sheets access. Connect again and leave every requested permission on.',
  connect_store: 'The hub could not save the Google connection. Ask a lead to check the hub log.',
};

const STATUS_LABEL = {
  needs_human: 'Needs a human',
  auto_bounced_ihn: 'Bounced to CS (IHN)',
  auto_bounced_ihn_peak: 'Bounced to CS (peak)',
  correlated_bounced: 'Bounced to CS (correlated)',
  handled_duplicate: 'Duplicate',
  categorized: 'Categorized',
  passthrough: 'Passthrough',
  auto_closed: 'Auto-closed',
  auto_closed_ooo: 'Auto-closed (out of office)',
  auto_closed_maintenance: 'Auto-closed (maintenance)',
  auto_closed_blacklist: 'Auto-closed (blacklist)',
  pbs_failure: 'Backup failure',
  queued_for_peak: 'Queued for peak',
};

const VIEWS = [
  { id: 'overview', label: 'Overview', icon: 'pulse', title: 'Overview', sub: 'What the agent is doing right now.' },
  { id: 'inbox', label: 'Inbox', icon: 'inbox', title: 'Needs a human', sub: 'Tickets the agent escalated, with the evidence behind it.' },
  { id: 'activity', label: 'Activity', icon: 'bars', title: 'Activity', sub: 'Every decision, device action and governance event.' },
  { id: 'sites', label: 'Sites', icon: 'pin', title: 'Sites', sub: 'Site history, straight from the decision log.' },
  { id: 'security', label: 'Security', icon: 'shield', min: 'tech', title: 'Suspected injections', sub: 'Tickets whose text tried to instruct the agent, with who delivered them.' },
  { id: 'agent', label: 'Agent', icon: 'terminal', min: 'tech', title: 'Your agent', sub: 'A private terminal on the hub: your workspace, your session, your context.' },
  { id: 'board', label: 'Board', icon: 'board', title: 'Board', sub: 'A shared whiteboard for one incident: what we learned, what we suspect, what we do next.' },
  { id: 'settings', label: 'Settings', icon: 'gear', title: 'Settings and connections', sub: 'Connect your own services once; the hub fills in the rest.' },
  { id: 'arcade', label: 'Arcade', icon: 'game', title: 'Arcade', sub: 'Four small games for between tickets. Scores are yours, nothing here is operational.' },
  { id: 'leaderboard', label: 'Hall of Fame', icon: 'trophy', title: 'Hall of Fame', sub: 'Best runs, duel records and recent finishes from the break room.' },
  { id: 'roster', label: 'Team', icon: 'people', min: 'lead', title: 'Team and access', sub: 'Who signs in as what, what their pane may do, and the tokens their agents use.' },
  // Opened from Settings, so it has no entry of its own in the navigation.
  { id: 'admin', nav: false, min: 'lead', title: 'Hub administration', sub: 'Lead only. Connections the hub holds for the team; values are never shown.' },
];

const state = {
  mode: 'session',   // 'session' (Google) or 'token' (an install without sign-in)
  token: '',         // only in token mode
  who: null,         // the /api/v1/session payload
  view: 'overview',
  timer: null,
  stream: null,
  inbox: [],
  inboxTotal: 0,
  inboxFilter: 'open',
  inboxQuery: '',
  inboxOpenError: null,
  inboxOpenChecked: false,
  inboxRetry: null,
  inboxSelected: null,
  activity: [],
  activityQuery: '',
  activitySource: 'all',
  sites: [],
  sitesQuery: '',
  siteSelected: null,
  security: [],
  securityQuery: '',
  securitySelected: null,
  arcade: null,
  hall: 'duel',
  board: { list: [], board: null, id: null, stream: null, people: [], actions: [], templates: [], inspector: null, busy: false, draft: null, inspectorEditing: null, createRolesReady: false },
  pane: { info: null, active: null, agents: {}, prefill: null },
  settings: null,
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  pulse: 'M3 13h4l2-7 3 14 2-7h5',
  inbox: 'M4 6h16v8l-3 4H7l-3-4zM4 14h4l1 2h6l1-2h4',
  bars: 'M5 19V11M10 19V5M15 19v-6M20 19V8',
  pin: 'M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11zM12 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  people: 'M9 19v-1.5A3.5 3.5 0 0 1 12.5 14h-1A3.5 3.5 0 0 1 15 17.5V19M13.5 10.5a3 3 0 1 0-3-3 3 3 0 0 0 3 3M20 19v-1a3.5 3.5 0 0 0-2.5-3.35',
  shield: 'M12 3.5l7 2.6v5.4c0 4.3-2.9 7.4-7 8.9-4.1-1.5-7-4.6-7-8.9V6.1zM9 12l2.2 2.2L15.5 10',
  terminal: 'M4 5h16v14H4zM7.5 10l2.5 2-2.5 2M12.5 14h4',
  game: 'M8 6h8a5 5 0 0 1 4.6 7l-1 2.4a2.4 2.4 0 0 1-4 .6L14 14h-4l-1.6 2a2.4 2.4 0 0 1-4-.6L3.4 13A5 5 0 0 1 8 6zM8.5 10v2M7.5 11h2M15 10.5h.01M16.5 12h.01',
  trophy: 'M9 4h6v4a3 3 0 0 1-6 0zM9 5H5.5v1.5A3.5 3.5 0 0 0 9 10M15 5h3.5v1.5A3.5 3.5 0 0 1 15 10M12 11v4M9 19h6M10.5 19v-4h3v4',
  board: 'M4 5h16v14H4zM4 9.5h16M9.5 9.5V19',
  gear: 'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM19.4 13.5l1.7 1-2 3.4-1.9-.7a7.4 7.4 0 0 1-1.7 1l-.3 2h-4l-.3-2a7.4 7.4 0 0 1-1.7-1l-1.9.7-2-3.4 1.7-1a7.6 7.6 0 0 1 0-2l-1.7-1 2-3.4 1.9.7a7.4 7.4 0 0 1 1.7-1l.3-2h4l.3 2a7.4 7.4 0 0 1 1.7 1l1.9-.7 2 3.4-1.7 1a7.6 7.6 0 0 1 0 2z',
};

function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICONS[name] || ICONS.pulse);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

function show(node, visible) { if (node) node.hidden = !visible; }
function clear(node) { if (node) node.replaceChildren(); }
function text(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback === undefined ? '—' : fallback;
  return String(value);
}
function can(min) { return (RANK[state.who && state.who.role] || 0) >= RANK[min]; }

function fillFacts(node, rows) {
  if (!node) return;
  clear(node);
  for (const [term, value, cls] of rows) {
    const dd = el('dd', null, cls ? el('span', { class: 'badge ' + cls, text: String(value) }) : String(value));
    node.append(el('dt', null, term), dd);
  }
}

function badge(severity, label) {
  return el('span', { class: 'badge ' + severity, text: label });
}

function timeAgo(iso) {
  const when = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(when)) return '—';
  const s = Math.max(0, Math.round((Date.now() - when) / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

function ageOf(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) return '—';
  if (s < 60) return s + 's';
  if (s < 3600) return Math.round(s / 60) + 'm';
  if (s < 86400) return Math.round(s / 3600) + 'h';
  return Math.round(s / 86400) + 'd';
}

function statusLabel(status) {
  return STATUS_LABEL[status] || text(status, 'unknown');
}

// ---------------------------------------------------------------------------
// Sonar links: a ticket id on this page opens the real ticket in a new tab
// ---------------------------------------------------------------------------
// The base is the hub's configured Sonar address (an address, never a token); Sonar's ticket route is
// /app#/tickets/show/<id>. Without a configured base the id stays plain text rather than a dead link.
function sonarTicketUrl(id) {
  const base = state.who && state.who.sonar_base_url ? String(state.who.sonar_base_url).replace(/\/+$/, '') : '';
  const value = String(id === undefined || id === null ? '' : id).trim();
  if (!base || !value || value === '?') return '';
  return base + '/app#/tickets/show/' + encodeURIComponent(value);
}

function ticketLink(id, options) {
  const opts = options || {};
  const label = opts.label || ('#' + String(id === undefined || id === null ? '?' : id));
  const url = sonarTicketUrl(id);
  if (!url) return el('span', { class: 'ticket-id', text: label });
  return el('a', {
    class: 'ticket-link',
    href: url,
    target: '_blank',
    rel: 'noopener noreferrer',
    title: 'Open ' + label + ' in Sonar',
    onclick: (event) => event.stopPropagation(),
  }, label, el('span', { class: 'ticket-link-arrow', text: ' ↗' }));
}

function ticketButton(id, label) {
  const url = sonarTicketUrl(id);
  if (!url) return null;
  return el('a', {
    class: 'button small ghost ticket-open',
    href: url,
    target: '_blank',
    rel: 'noopener noreferrer',
    title: 'Open this ticket in Sonar',
  }, label || 'Open in Sonar ↗');
}

function setStatus(message) {
  const node = $('status');
  if (node) node.textContent = message || '';
}

let toastTimer = null;
function toast(message) {
  let box = document.querySelector('.toasts');
  if (!box) {
    box = el('div', { class: 'toasts' });
    document.body.appendChild(box);
  }
  box.replaceChildren(el('div', { class: 'toast', text: message }));
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.replaceChildren(); }, 3200);
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function api(pathname, options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  const headers = {};
  if (state.token) headers.Authorization = 'Bearer ' + state.token;
  else if (method !== 'GET') headers['X-NOC-Session'] = '1';
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(pathname, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    cache: 'no-store',
    credentials: state.token ? 'omit' : 'same-origin',
  });
  let payload = null;
  try { payload = await res.json(); } catch (_) { payload = null; }
  if (res.status === 401) {
    if (state.mode === 'session') return signInAgain();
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

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

function navViews() {
  return VIEWS.filter((view) => !view.min || can(view.min));
}

function buildNav() {
  const nav = $('nav');
  clear(nav);
  for (const view of navViews().filter((v) => v.nav !== false)) {
    const count = view.id === 'inbox' ? el('span', { class: 'count', id: 'nav-count', hidden: true }) : null;
    const button = el('button', {
      type: 'button',
      'data-view': view.id,
      onclick: () => setView(view.id),
    }, icon(view.icon), el('span', null, view.label), count);
    nav.appendChild(button);
  }
}

function updateNavCount() {
  const node = $('nav-count');
  if (!node) return;
  const n = state.inboxTotal;
  node.textContent = n > 99 ? '99+' : String(n);
  node.hidden = !n;
}

function setView(id, arg) {
  const view = navViews().find((v) => v.id === id) || VIEWS[0];
  // Leaving the arcade stops its round rather than scoring half a game in the background.
  if (state.view === 'arcade' && view.id !== 'arcade' && window.Arcade) Arcade.stop();
  state.view = view.id;
  for (const section of document.querySelectorAll('.view')) {
    section.hidden = section.id !== 'view-' + view.id;
  }
  for (const button of document.querySelectorAll('#nav button')) {
    if (button.dataset.view === view.id) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  $('view-title').textContent = view.title;
  $('view-sub').textContent = view.sub;
  setHash(view.id, arg);
  show($('live'), view.id === 'activity' && Boolean(state.stream));
  if (view.id === 'overview') renderOverview();
  if (view.id === 'inbox') renderInbox(arg);
  if (view.id === 'activity') renderActivity();
  if (view.id === 'sites') renderSites(arg);
  if (view.id === 'security') renderSecurity(arg);
  if (view.id === 'agent') renderAgent();
  if (view.id === 'board') renderBoard(arg);
  else if (state.board.stream && state.view !== 'board') boardClose();
  if (view.id === 'settings') loadSettings();
  if (view.id === 'arcade') renderArcade();
  if (view.id === 'leaderboard') renderLeaderboard();
  if (view.id === 'roster') loadRoster();
  if (view.id === 'admin') renderAdmin();
}

/** The hash carries the open item, so a tech can paste a link to the ticket or site they mean. */
function setHash(view, arg) {
  const wanted = '#' + view + (arg ? '/' + encodeURIComponent(arg) : '');
  if (location.hash !== wanted) history.replaceState(null, '', wanted);
}

// ---------------------------------------------------------------------------
// Sign-in / session
// ---------------------------------------------------------------------------

function stopStream() {
  if (state.stream) {
    try { state.stream.close(); } catch (_) { /* already closed */ }
    state.stream = null;
  }
  show($('live'), false);
}

function startStream() {
  if (state.stream || typeof EventSource === 'undefined') return;
  const source = new EventSource('/api/v1/stream');
  source.addEventListener('ready', () => { show($('live'), state.view === 'activity'); });
  source.addEventListener('activity', (message) => {
    let event = null;
    try { event = JSON.parse(message.data); } catch (_) { return; }
    if (!event || !event.ts) return;
    state.activity.unshift(event);
    if (state.activity.length > ACTIVITY_KEEP) state.activity.pop();
    if (state.view === 'activity') renderActivityList();
    if (state.view === 'overview') renderOverviewFeed('overview-activity', state.activity.slice(0, 8), 'overview-activity-empty');
  });
  source.onerror = () => { show($('live'), false); };
  state.stream = source;
}

function signInAgain() {
  stopStream();
  state.token = '';
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  location.assign('/auth/login?next=%2Fui%2F');
  throw new Error('unauthorized');
}

function signOut(message) {
  stopStream();
  paneTeardown();
  state.pane.prefill = null;
  if (window.Arcade) Arcade.stop();
  boardClose();
  state.token = '';
  state.who = null;
  try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) { /* private mode */ }
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  show($('app'), false);
  show($('guest'), false);
  show($('signin'), true);
  show($('signin-google'), state.mode === 'session');
  show($('signin-token'), state.mode === 'token');
  $('token').value = '';
  $('signin-error').textContent = message || '';
  show($('signin-error'), Boolean(message));
  setStatus('');
}

function guestView() {
  stopStream();
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  show($('app'), false);
  show($('signin'), false);
  show($('guest'), true);
  fillFacts($('guest-facts'), [
    ['Signed in as', text(state.who && state.who.email, 'unknown')],
    ['Service', text(state.who && state.who.service, 'noc-agent')],
    ['Status', state.who && state.who.service_ok ? 'up' : 'down', state.who && state.who.service_ok ? 'ok' : 'bad'],
  ]);
}

function showApp() {
  show($('signin'), false);
  show($('guest'), false);
  show($('app'), true);
  show($('refresh'), true);
  show($('signout'), true);
  $('identity').replaceChildren(
    el('strong', null, (state.who.name ? state.who.name + ' · ' : '') + state.who.handle),
    el('span', null, state.who.role + (state.who.email ? ' · ' + state.who.email : '')),
  );
  show($('identity'), true);
  show($('claim-row'), can('tech'));
  show($('handoff-card'), can('tech'));
  // Anything marked with a minimum role disappears below it (device and security filters, for a viewer).
  for (const node of document.querySelectorAll('[data-min-role]')) show(node, can(node.dataset.minRole));
  buildNav();
}

function renderSession() {
  if (!state.who.registered) return guestView();
  showApp();
  // #inbox/<ticket> and #sites/<site> open that item; anything else falls back to the overview.
  const [hashView, ...rest] = location.hash.slice(1).split('/');
  const select = rest.length ? decodeURIComponent(rest.join('/')) : null;
  setView(navViews().some((v) => v.id === hashView) ? hashView : 'overview', select);
  startStream();
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(() => { if (state.who && state.who.registered) refreshCurrent(); }, REFRESH_MS);
}

function refreshCurrent() {
  if (state.view === 'overview') return renderOverview();
  if (state.view === 'inbox') return renderInbox();
  if (state.view === 'sites') return renderSites();
  if (state.view === 'security') return renderSecurity();
  if (state.view === 'arcade') return loadArcade().then(paintArcade);
  if (state.view === 'leaderboard') return loadArcade().then(paintHall);
  if (state.view === 'settings') return loadSettings();
  if (state.view === 'roster') return loadRoster();
  if (state.view === 'admin') return renderAdmin();
  return Promise.resolve();
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

// The inbox and the feed are the same shape on screen: a severity, a headline and its context.
function inboxAsFeed(item) {
  return {
    severity: item.status === 'needs_human' ? 'warn' : 'info',
    title: statusLabel(item.status),
    detail: [item.escalation_reason,
      item.confidence === null || item.confidence === undefined ? null : item.confidence + '%'].filter(Boolean).join(' · '),
    ticket_id: item.ticket_id,
    site: item.site,
    operator: null,
    ts: item.ts,
    source: 'ticket',
  };
}

function openFromFeed(event) {
  setView('inbox');
  if (event.ticket_id) {
    state.inboxSelected = event.ticket_id;
    openInboxItem(event.ticket_id);
  }
}

function renderOverviewFeed(nodeId, events, emptyId) {
  const node = $(nodeId);
  clear(node);
  for (const event of events) {
    const line = el('li', { class: 'clickable', onclick: () => openFromFeed(event) },
      el('span', { class: 'dot ' + (event.severity || 'info') }),
      el('span', { class: 'what' },
        el('span', { class: 'title', text: event.source === 'ticket' ? statusLabel(event.title) : event.title }),
        (() => {
          const meta = el('span', { class: 'meta' });
          if (event.ticket_id) meta.append('ticket ', ticketLink(event.ticket_id), ' · ');
          meta.append([event.site, event.operator ? 'by ' + event.operator : null, event.detail].filter(Boolean).join(' · '));
          return meta;
        })()),
      el('span', { class: 'when', text: timeAgo(event.ts) }),
    );
    node.appendChild(line);
  }
  show($(emptyId), events.length === 0);
}

async function renderOverview() {
  try {
    const [payload, inbox, activity] = await Promise.all([
      api('/api/v1/state'),
      api('/api/v1/inbox?limit=100&open=1'),
      api('/api/v1/activity?limit=8'),
    ]);
    const queue = payload.queue || {};
    const breaker = payload.breaker || {};

    state.inbox = Array.isArray(inbox.items) ? inbox.items : [];
    state.inboxTotal = Number.isFinite(Number(inbox.total)) ? Number(inbox.total) : state.inbox.length;
    state.inboxOpenChecked = Boolean(inbox.open_checked);
    state.inboxOpenError = inbox.open_checked ? null : (inbox.open_error || null);
    if (!inbox.open_checked && !inbox.open_error) scheduleInboxRetry();
    updateNavCount();

    $('tile-pending').textContent = text(queue.pending, '0');
    $('tile-pending-sub').textContent = queue.processing ? 'agent is working the queue' : 'waiting for the agent';

    $('tile-agent').textContent = queue.processing ? 'Running' : 'Idle';
    $('tile-agent-sub').textContent = payload.last_batch_age_s === null || payload.last_batch_age_s === undefined
      ? 'no batch yet'
      : 'last run ' + ageOf(payload.last_batch_age_s) + ' ago';

    $('tile-inbox').textContent = String(state.inboxTotal);
    $('tile-inbox-sub').textContent = state.inboxTotal
      ? (state.inboxOpenError ? 'queue check unavailable' : (state.inboxOpenChecked ? 'open in the NOC queue' : 'checking the NOC queue…'))
      : 'all clear';

    $('tile-breaker').textContent = breaker.open ? 'Open' : 'Closed';
    $('tile-breaker-sub').textContent = breaker.open ? 'autonomous bounces blocked' : (payload.quota_paused ? 'model quota paused' : 'autonomy healthy');
    $('tile-breaker-sub').className = 'tile-sub ' + (breaker.open || payload.quota_paused ? 'bad' : 'good');

    renderOverviewFeed('overview-inbox', state.inbox.slice(0, 5).map(inboxAsFeed), 'overview-inbox-empty');
    state.activity = Array.isArray(activity.events) ? activity.events.slice() : [];
    renderOverviewFeed('overview-activity', state.activity, 'overview-activity-empty');

    await loadClaims();
    setStatus('Updated ' + new Date().toLocaleTimeString() + ' · every ' + (REFRESH_MS / 1000) + 's');
  } catch (err) {
    if (err && (err.message === 'unauthorized' || err.message === 'not_registered')) return;
    setStatus('Could not refresh: ' + err.message);
  }
}

async function loadClaims() {
  const payload = await api('/api/v1/claims');
  const claims = Array.isArray(payload.claims) ? payload.claims : [];
  const me = state.who ? state.who.handle : '';
  const body = $('claims-body');
  clear(body);
  for (const claim of claims) {
    const row = el('tr');
    const id = text(claim.ticket_id, '?');
    const holder = text(claim.holder, '?');
    row.appendChild(el('td', null, ticketLink(id, { label: id })));
    for (const value of [holder, text(claim.expires_at), text(claim.note, '')]) {
      row.appendChild(el('td', null, value));
    }
    const actions = el('td');
    if (can('tech') && (holder === me || state.who.role === 'lead')) {
      actions.appendChild(el('button', {
        type: 'button',
        class: 'link',
        text: holder === me ? 'release' : 'force release',
        onclick: () => releaseClaim(id, holder !== me),
      }));
    }
    row.appendChild(actions);
    body.appendChild(row);
  }
  show($('claims-empty'), claims.length === 0);
}

async function claim() {
  const ticket = $('claim-ticket').value.trim();
  const note = $('claim-note').value.trim();
  show($('claim-error'), false);
  if (!ticket) {
    $('claim-error').textContent = 'A ticket id is required.';
    show($('claim-error'), true);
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
    show($('claim-error'), true);
  }
}

async function releaseClaim(ticket, force) {
  if (force && !confirm('Release ' + ticket + ' from another holder?')) return;
  try {
    await api('/api/v1/claims/' + encodeURIComponent(ticket) + (force ? '?force=1' : ''), { method: 'DELETE' });
    await loadClaims();
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('claim-error').textContent = 'Release failed: ' + err.message;
    show($('claim-error'), true);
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
      clear(node);
      if (items.length === 0) {
        node.appendChild(el('li', { class: 'muted', text: 'nothing here' }));
        return;
      }
      for (const item of items) node.appendChild(el('li', null, render(item)));
    };

    list($('handoff-claims'), claims, (c) =>
      'ticket ' + text(c.ticket_id, '?') + ': ' + text(c.holder, '?') + ' until ' + text(c.expires_at)
      + (c.note ? ' — ' + c.note : ''));
    $('handoff-statuses').textContent = Object.keys(statuses).length
      ? Object.keys(statuses).sort().map((k) => k + ': ' + statuses[k]).join(' · ')
      : 'no settled tickets in this window';
    list($('handoff-decisions'), decisions, (row) =>
      text(row.ts) + ' ' + text(row.kind) + ' '
      + text(row.escalation_reason || row.outcome || row.status, '')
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

// ---------------------------------------------------------------------------
// Inbox
// ---------------------------------------------------------------------------

function inboxMatches(item) {
  if (state.inboxFilter === 'needs_human' && item.status !== 'needs_human') return false;
  if (state.inboxFilter === 'queued_for_peak' && item.status !== 'queued_for_peak') return false;
  const q = state.inboxQuery.trim().toLowerCase();
  if (!q) return true;
  return [item.ticket_id, item.site, item.escalation_reason, item.category, item.status, item.analyzer_site]
    .filter(Boolean).some((value) => String(value).toLowerCase().includes(q));
}

function renderInboxList() {
  const node = $('inbox-list');
  clear(node);
  const items = state.inbox.filter(inboxMatches);
  for (const item of items) {
    const selected = state.inboxSelected === item.ticket_id;
    node.appendChild(el('li', {
      class: selected ? 'on' : null,
      onclick: () => openInboxItem(item.ticket_id),
    },
    el('span', { class: 'id' }, ticketLink(item.ticket_id, { label: '#' + text(item.ticket_id, '?') })),
    el('span', { class: 'what' },
      el('span', { class: 'line1' },
        badge(item.status === 'needs_human' ? 'warn' : 'info', statusLabel(item.status)),
        el('span', { text: text(item.site, 'no site') }),
        item.category ? el('span', { class: 'muted small', text: item.category }) : null),
      el('span', { class: 'line2', text: [
        item.escalation_reason,
        item.confidence === null || item.confidence === undefined ? null : item.confidence + '% confident',
        item.priority,
      ].filter(Boolean).join(' · ') })),
    el('span', { class: 'right', text: ageOf(item.age_s) }),
    ));
  }
  const openMode = state.inboxFilter === 'open';
  $('inbox-count').textContent = openMode
    ? items.length + (state.inboxOpenChecked
      ? ' open in the NOC queue'
      : state.inboxOpenError ? ' shown · queue check failed, showing all' : ' shown · checking the NOC queue…')
    : (items.length === state.inboxTotal ? items.length + ' shown' : items.length + ' of ' + state.inboxTotal + ' shown');
  if (!openMode && state.inboxOpenError) $('inbox-count').textContent += ' · queue check failed';
  show($('inbox-empty'), items.length === 0);
}

function agentBrief(item) {
  const lines = [
    'NOC ticket ' + item.ticket_id + (item.site ? ' — ' + item.site : '') + ' needs a human decision.',
    item.status ? 'Agent outcome: ' + statusLabel(item.status) + ' (' + item.status + ')' : null,
    item.category ? 'Category: ' + item.category : null,
    item.priority ? 'Priority: ' + item.priority : null,
    item.confidence === null || item.confidence === undefined ? null : 'Agent confidence: ' + item.confidence + '%',
    item.escalation_reason ? 'Escalation: ' + item.escalation_reason : null,
    item.analyzer_site ? 'Analyzer site: ' + item.analyzer_site : null,
  ].filter(Boolean);
  if (Array.isArray(item.evidence) && item.evidence.length) {
    lines.push('', 'Evidence from the automated review:');
    for (const line of item.evidence) lines.push('- ' + line);
  }
  lines.push('', 'Follow the ticket workflow in AGENTS.md. Confirm the site and the path analysis '
    + 'yourself before changing anything, and report what you found before posting to Sonar.');
  return lines.join('\n');
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch (_) {
    // A plain-HTTP install is not a secure context, so clipboard API is unavailable there.
    const area = el('textarea', { readonly: true, style: 'position:fixed;opacity:0;top:0;left:0' });
    area.value = value;
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    area.remove();
    return ok;
  }
}

function openInboxItem(ticketId) {
  state.inboxSelected = ticketId;
  setHash('inbox', ticketId);
  const item = state.inbox.find((row) => row.ticket_id === ticketId);
  const panel = $('inbox-detail');
  if (!item) { show(panel, false); renderInboxList(); return; }
  clear(panel);

  const actions = el('div', { class: 'actions' });
  if (item.ticket_open === false) {
    actions.appendChild(el('span', { class: 'muted small',
      text: 'No longer in the NOC queue — the agent already moved or closed it, so there is nothing to claim.' }));
  }
  if (can('tech') && item.ticket_open !== false) {
    actions.appendChild(el('button', {
      type: 'button',
      class: 'button',
      text: 'Claim this ticket',
      onclick: async () => {
        try {
          await api('/api/v1/claims', { method: 'POST', body: { ticket_id: item.ticket_id, note: 'picked up from the inbox' } });
          toast('Claimed ' + item.ticket_id);
          if (state.view === 'overview') await loadClaims();
        } catch (err) {
          toast(err.status === 409 ? 'Someone else has it' : 'Claim failed: ' + err.message);
        }
      },
    }));
  }
  const sonar = ticketButton(item.ticket_id, 'Open in Sonar ↗');
  if (sonar) actions.appendChild(sonar);
  actions.appendChild(el('button', {
    type: 'button',
    class: 'button ghost',
    text: 'Copy agent brief',
    onclick: async () => {
      const ok = await copyText(agentBrief(item));
      toast(ok ? 'Brief copied — paste it into your own agent' : 'Copy failed; select the evidence by hand');
    },
  }));

  panel.append(
    el('div', { class: 'detail-head' },
      el('h2', null, '#' + text(item.ticket_id, '?')),
      badge(item.status === 'needs_human' ? 'warn' : 'info', statusLabel(item.status))),
    el('p', { class: 'site', text: text(item.site, 'no site resolved') }),
    (() => {
      const facts = el('dl', { class: 'facts' });
      fillFacts(facts, [
        ['Raised', timeAgo(item.ts) + ' ago'],
        ['Category', text(item.category)],
        ['Priority', text(item.priority)],
        ['Complexity', text(item.complexity)],
        ['Confidence', item.confidence === null || item.confidence === undefined ? '—' : item.confidence + '%'],
        ['Escalation', text(item.escalation_reason)],
        ['Analyzer site', text(item.analyzer_site)],
        ['Analysis', text(item.bottleneck_analysis)],
        ['Queue', item.ticket_open === true ? 'Open in the NOC queue'
          : item.ticket_open === false ? 'Handled / moved out of the NOC queue' : 'not checked'],
        ['Operator', text(item.operator)],
      ]);
      return facts;
    })(),
    actions,
  );

  if (Array.isArray(item.evidence) && item.evidence.length) {
    panel.append(el('h3', { style: 'margin-top:16px', text: 'Evidence' }));
    const list = el('ul', { class: 'evidence' });
    for (const line of item.evidence) list.appendChild(el('li', null, line));
    panel.append(list);
  }
  show(panel, true);
  renderInboxList();
}

function scheduleInboxRetry() {
  if (state.inboxRetry) return;
  state.inboxRetry = setTimeout(() => {
    state.inboxRetry = null;
    if (state.view === 'inbox') renderInbox();
    else if (state.view === 'overview') renderOverview();
  }, 1500);
}

async function renderInbox(select) {
  if (select) state.inboxSelected = String(select);
  try {
    const openOnly = state.inboxFilter === 'open';
    const payload = await api('/api/v1/inbox?limit=100' + (openOnly ? '&open=1' : ''));
    state.inbox = Array.isArray(payload.items) ? payload.items : [];
    state.inboxTotal = Number.isFinite(Number(payload.total)) ? Number(payload.total) : state.inbox.length;
    state.inboxOpenChecked = Boolean(payload.open_checked);
    state.inboxOpenError = payload.open_checked ? null : (payload.open_error || null);
    if (!payload.open_checked && !payload.open_error) scheduleInboxRetry();
    updateNavCount();
    if (state.inboxSelected && !state.inbox.some((item) => item.ticket_id === state.inboxSelected)) {
      state.inboxSelected = null;
      show($('inbox-detail'), false);
    }
    renderInboxList();
    if (state.inboxSelected) openInboxItem(state.inboxSelected);
  } catch (err) {
    if (err && (err.message === 'unauthorized' || err.message === 'not_registered')) return;
    setStatus('Could not load the inbox: ' + err.message);
  }
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

function activityMatches(event) {
  // A bounce is a ticket decision: it belongs under Tickets, not in a filter of its own.
  const source = event.source === 'bounce' ? 'ticket' : event.source;
  if (state.activitySource !== 'all' && source !== state.activitySource) return false;
  // A viewer has no device or security chips, and the server sends no such events to them.
  if (!can('tech') && (source === 'device' || source === 'security')) return false;
  const q = state.activityQuery.trim().toLowerCase();
  if (!q) return true;
  return [event.title, event.detail, event.ticket_id, event.site, event.operator, event.source]
    .filter(Boolean).some((value) => String(value).toLowerCase().includes(q));
}

function renderActivityList() {
  const node = $('activity-list');
  clear(node);
  const events = state.activity.filter(activityMatches);
  for (const event of events) {
    node.appendChild(el('li', {
      class: event.ticket_id ? 'clickable' : null,
      onclick: event.ticket_id && event.source !== 'device' ? () => setView('inbox') : null,
    },
    el('span', { class: 'dot ' + (event.severity || 'info') }),
          el('span', { class: 'what' },
        el('span', { class: 'title', text: event.source === 'ticket' ? statusLabel(event.title) : text(event.title) }),
        (() => {
          const meta = el('span', { class: 'meta' });
          if (event.ticket_id) meta.append('ticket ', ticketLink(event.ticket_id), ' · ');
          meta.append([event.site,
            event.operator ? 'by ' + event.operator : null,
            event.detail,
            event.confidence === null || event.confidence === undefined ? null : event.confidence + '%',
          ].filter(Boolean).join(' · '));
          return meta;
        })()),
    el('span', { class: 'when', text: timeAgo(event.ts) }),
    ));
  }
  $('activity-count').textContent = events.length + ' shown';
  show($('activity-empty'), events.length === 0);
}

async function renderActivity() {
  try {
    const payload = await api('/api/v1/activity?limit=120');
    const fetched = Array.isArray(payload.events) ? payload.events : [];
    // Keep anything the stream already delivered that the fetch may have missed.
    const seen = new Set(fetched.map((event) => event.id));
    const extra = state.activity.filter((event) => !seen.has(event.id));
    state.activity = fetched.concat(extra)
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
      .slice(0, ACTIVITY_KEEP);
    renderActivityList();
  } catch (err) {
    if (err && (err.message === 'unauthorized' || err.message === 'not_registered')) return;
    setStatus('Could not load the feed: ' + err.message);
  }
}

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

async function renderSites(select) {
  if (select) state.siteSelected = String(select);
  try {
    const query = state.sitesQuery.trim() ? '?q=' + encodeURIComponent(state.sitesQuery.trim().slice(0, 40)) : '';
    const payload = await api('/api/v1/sites' + query);
    state.sites = Array.isArray(payload.sites) ? payload.sites : [];
    const body = $('sites-body');
    clear(body);
    for (const site of state.sites) {
      const row = el('tr', {
        class: 'clickable',
        onclick: () => openSite(site.site),
      },
      el('td', null, site.site),
      el('td', null, String(site.tickets)),
      el('td', null, site.needing_human ? el('span', { class: 'badge warn', text: String(site.needing_human) }) : '0'),
      el('td', null, site.last_status ? statusLabel(site.last_status) : '—'),
      el('td', null, timeAgo(site.last_ts) + ' ago'),
      );
      body.appendChild(row);
    }
    $('sites-count').textContent = state.sites.length + ' sites' + (payload.total && payload.total > state.sites.length ? ' of ' + payload.total : '');
    show($('sites-empty'), state.sites.length === 0);
    if (state.siteSelected) openSite(state.siteSelected);
  } catch (err) {
    if (err && (err.message === 'unauthorized' || err.message === 'not_registered')) return;
    setStatus('Could not load sites: ' + err.message);
  }
}

async function openSite(name) {
  state.siteSelected = name;
  setHash('sites', name);
  const panel = $('site-detail');
  try {
    const payload = await api('/api/v1/site/' + encodeURIComponent(name));
    clear(panel);
    const counts = payload.counts || {};
    const facts = el('dl', { class: 'facts' });
    fillFacts(facts, [
      ['Tickets seen', String(text(counts.tickets, '0'))],
      ['Records', String(text(counts.records, '0'))],
      ['Needs a human', String(text(counts.needing_human, '0'))],
      ['Queued for peak', String(text(counts.peak_queued, '0'))],
    ]);
    panel.append(
      el('div', { class: 'detail-head' }, el('h2', null, name)),
      el('p', { class: 'site', text: 'from the decision log' }),
      facts,
    );
    if (Array.isArray(payload.peak) && payload.peak.length) {
      panel.append(el('h3', { style: 'margin-top:16px', text: 'Peak queue' }));
      const list = el('ul', { class: 'evidence' });
      for (const item of payload.peak) {
        list.appendChild(el('li', null, 'ticket ', ticketLink(item.ticket_id),
          item.enqueued_at ? ' · queued ' + timeAgo(item.enqueued_at) + ' ago' : ''));
      }
      panel.append(list);
    }
    if (Array.isArray(payload.recent) && payload.recent.length) {
      panel.append(el('h3', { style: 'margin-top:16px', text: 'Recent outcomes' }));
      const list = el('ul', { class: 'feed' });
      for (const row of payload.recent) {
        list.appendChild(el('li', null,
          el('span', { class: 'dot ' + (row.status === 'needs_human' ? 'warn' : (row.kind === 'bounce' ? 'ok' : 'info')) }),
          el('span', { class: 'what' },
            el('span', { class: 'title', text: row.kind === 'bounce'
              ? 'Bounce · ' + text(row.reason, '')
              : statusLabel(row.status) }),
            el('span', { class: 'meta' },
              row.ticket_id ? el('span', null, 'ticket ', ticketLink(row.ticket_id, { label: row.ticket_id }), ' · ') : null,
              [row.category,
                row.confidence === null || row.confidence === undefined ? null : row.confidence + '%',
                row.escalation_reason].filter(Boolean).join(' · '))),
          el('span', { class: 'when', text: timeAgo(row.ts) }),
        ));
      }
      panel.append(list);
    }
    show(panel, true);
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    toast('Could not load that site: ' + err.message);
  }
}

// ---------------------------------------------------------------------------
// Security: tickets the agent declined as a suspected injection
// ---------------------------------------------------------------------------

function stamp(iso) {
  const when = iso ? new Date(iso) : null;
  return when && !Number.isNaN(when.getTime()) ? when.toLocaleString() : '—';
}

function securityMatches(item) {
  const q = state.securityQuery.trim().toLowerCase();
  if (!q) return true;
  const origin = item.origin || {};
  return [item.ticket_id, item.subject, origin.remote, origin.forwarded_for, origin.real_ip,
    origin.user_agent, origin.job_id, origin.source]
    .filter(Boolean).some((value) => String(value).toLowerCase().includes(q));
}

function renderSecurityList() {
  const body = $('security-body');
  clear(body);
  const items = state.security.filter(securityMatches);
  for (const item of items) {
    const origin = item.origin || {};
    body.appendChild(el('tr', { class: 'clickable', onclick: () => openSecurityItem(item.ticket_id) },
      el('td', null, ticketLink(item.ticket_id)),
      el('td', null, text(item.subject, '—')),
      el('td', null, text(origin.forwarded_for || origin.remote, 'not recorded')),
      el('td', null, timeAgo(item.ts) + ' ago')));
  }
  $('security-count').textContent = items.length + ' of ' + state.security.length;
  show($('security-empty'), items.length === 0);
}

/** A plain-text record of one attempt, for handing to whoever owns security. No HTML, no links. */
function incidentText(item) {
  const origin = item.origin || {};
  return [
    'Suspected prompt injection — NOC ticket ' + item.ticket_id,
    item.subject ? 'Subject: ' + item.subject : null,
    'Detected: ' + stamp(item.ts),
    'Verdict: ' + statusLabel(item.status) + ' — the agent refused the instruction',
    '',
    'Delivery',
    '  Poster (webhook peer): ' + text(origin.remote, 'not recorded'),
    origin.forwarded_for ? '  X-Forwarded-For: ' + origin.forwarded_for : null,
    origin.real_ip ? '  X-Real-IP: ' + origin.real_ip : null,
    origin.user_agent ? '  User-Agent: ' + origin.user_agent : null,
    origin.source ? '  Webhook source: ' + origin.source : null,
    origin.job_id ? '  Job id: ' + origin.job_id : null,
    origin.content_type ? '  Content-Type: ' + origin.content_type : null,
    origin.content_length ? '  Bytes: ' + origin.content_length : null,
    origin.body_sha256 ? '  Payload hash: ' + origin.body_sha256 : null,
    '',
    'What the agent saw',
    ...(Array.isArray(item.evidence) ? item.evidence.map((line) => '- ' + line) : ['- (no evidence lines recorded)']),
  ].filter((line) => line !== null).join('\n');
}

function openSecurityItem(ticketId) {
  state.securitySelected = ticketId;
  setHash('security', ticketId);
  const item = state.security.find((row) => row.ticket_id === ticketId);
  const panel = $('security-detail');
  if (!item) { show(panel, false); renderSecurityList(); return; }
  clear(panel);

  const origin = item.origin || {};
  const facts = el('dl', { class: 'facts' });
  fillFacts(facts, [
    ['Ticket', text(item.ticket_id)],
    ['Subject', text(item.subject, 'not in the ingress record')],
    ['Detected', stamp(item.ts)],
    ['Verdict', statusLabel(item.status)],
    ['Confidence', item.confidence === null || item.confidence === undefined ? '—' : item.confidence + '%'],
    ['Poster', text(origin.remote, 'not recorded')],
    ['Forwarded for', text(origin.forwarded_for, '—')],
    ['X-Real-IP', text(origin.real_ip, '—')],
    ['User agent', text(origin.user_agent, '—')],
    ['Webhook', text(origin.source, '—')],
    ['Job id', text(origin.job_id, '—')],
    ['Content length', origin.content_length ? String(origin.content_length) + ' bytes' : '—'],
    ['Payload hash', text(origin.body_sha256, '—')],
  ]);

  panel.append(
    el('div', { class: 'detail-head' },
      el('h2', null, '#' + text(item.ticket_id, '?')),
      badge('bad', 'suspected injection')),
    el('p', { class: 'site', text: text(item.subject, 'no subject recorded') }),
    facts,
    el('p', { class: 'muted small', text: 'The poster is whoever delivered the webhook to this hub — N8N, or a proxy in front of it. A forwarded-for header, when present, is the chain in front of that peer. The ticket body is not stored here; the lines below are what the agent quoted when it declined.' }),
    el('div', { class: 'actions' },
      (() => { const link = ticketButton(item.ticket_id, 'Open ticket in Sonar ↗'); return link; })(),
      el('button', {
        type: 'button',
        class: 'button ghost',
        text: 'Copy incident',
        onclick: async () => {
          const ok = await copyText(incidentText(item));
          toast(ok ? 'Incident copied as plain text' : 'Copy failed; select the fields by hand');
        },
      })),
  );

  if (Array.isArray(item.evidence) && item.evidence.length) {
    panel.append(el('h3', { style: 'margin-top:16px', text: 'What the agent saw' }));
    const list = el('ul', { class: 'evidence' });
    for (const line of item.evidence) list.appendChild(el('li', null, line));
    panel.append(list);
  }
  show(panel, true);
  renderSecurityList();
}

async function renderSecurity(select) {
  if (!can('tech')) return; // the server refuses this read below tech anyway
  if (select) state.securitySelected = String(select);
  try {
    const payload = await api('/api/v1/security?limit=200');
    state.security = Array.isArray(payload.items) ? payload.items : [];
    $('sec-total').textContent = String(Number(payload.total) || 0);
    $('sec-posters').textContent = String((payload.posters || []).length);
    $('sec-last').textContent = state.security.length ? timeAgo(state.security[0].ts) : '—';
    $('sec-origin').textContent = state.security.filter((item) => item.origin).length + '/' + state.security.length;
    renderSecurityList();
    if (state.securitySelected) openSecurityItem(state.securitySelected);
  } catch (err) {
    if (err && (err.message === 'unauthorized' || err.message === 'not_registered')) return;
    setStatus('Could not load the security view: ' + err.message);
  }
}

// ---------------------------------------------------------------------------
// Settings: your own connections, and what the hub provides
// ---------------------------------------------------------------------------

const SETTINGS_REASON = {
  no_passphrase: 'The hub has no credential passphrase yet, so it cannot store personal tokens. Ask a lead to set NOC_MCP_PASSPHRASE, then restart the service.',
  no_store_path: 'The hub has no path for its member connection store. Ask a lead to check NOC_MEMBER_SECRETS_ENC.',
  store_unreadable: 'The hub could not read its member connection store. Ask a lead to check NOC_MCP_PASSPHRASE and the encrypted file.',
  unavailable: 'Personal connections are not available on this hub right now.',
};

async function loadSettings() {
  try {
    state.settings = await api('/api/v1/settings');
    renderSettings();
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    setStatus('Could not load your settings: ' + err.message);
  }
}

function setupStep(title, severity, label, detail) {
  return el('li', { class: 'setup-step' },
    el('div', { class: 'setup-step-head' }, el('strong', null, title), badge(severity, label)),
    el('p', { class: 'muted small', text: detail }));
}

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  fillFacts($('settings-who'), [
    ['Handle', text(s.handle)],
    ['Role', text(s.role)],
    ['Roster email', s.email || 'not linked (ask a lead)'],
    ['Agent pane', s.agent && s.agent.pane_enabled ? s.agent.scope : 'off'],
  ]);
  $('settings-agent-note').textContent = s.agent && s.agent.pane_enabled
    ? 'The Agent tab is a private terminal on the hub. Open it once and sign in there; that login stays in your own pane home, not in this page.'
    : 'The agent pane is not enabled on this hub.';

  const sonar = s.sonar || { connected: false };
  const mymate = s.mymate || { connected: false };
  const google = s.google || { connected: false };
  const shared = s.shared || [];
  const sharedReady = shared.filter((item) => item.status === 'ready').length;
  const stepState = (connected) => (connected ? ['ok', 'done'] : (s.can_connect ? ['warn', 'to do'] : ['info', 'not needed']));
  $('setup-steps').replaceChildren(
    setupStep('Connect Sonar', ...(sonar.connected ? ['ok', 'done'] : stepState(false)),
      sonar.connected
        ? 'Your comments, categories and bounces post as ' + (sonar.email || 'you') + '.'
        : (s.can_connect
          ? 'Paste a personal access token below so your work is attributed to you. It takes about a minute.'
          : 'A viewer reads and analyses; only a tech or lead posts to Sonar.')),
    setupStep('Connect MyMate', ...(mymate.connected ? ['ok', 'done'] : stepState(false)),
      mymate.connected
        ? 'Monitor changes and notes are made as ' + (mymate.user || 'you') + '.'
        : (s.can_connect
          ? 'Use your own MyMate login so changes there show your account.'
          : 'A viewer does not change the monitor.')),
    setupStep('Connect Google', ...(google.connected ? ['ok', 'done'] : (s.can_connect && s.google_connect && s.google_connect.available ? ['warn', 'to do'] : ['info', 'not available'])),
      google.connected
        ? 'Calendar and Sheets act as ' + (google.email || 'your Google account') + '.'
        : (s.google_connect && s.google_connect.available
          ? 'Grant Calendar and Sheets once so they act as you, not the shared account.'
          : 'Google consent is not configured on this hub.')),
    setupStep('Team tools', 'ok', 'provided',
      sharedReady + ' of ' + shared.length + ' shared services are ready from the hub; there is nothing for you to configure.'),
    setupStep('Sign in to your agent', 'info', 'once',
      s.agent && s.agent.pane_enabled
        ? 'Open the Agent tab and sign in the first time you use it. It stays signed in for that pane.'
        : 'The agent pane is off on this hub.'),
  );

  $('sonar-status').replaceChildren(badge(sonar.connected ? 'ok' : 'warn', sonar.connected ? 'connected' : 'not connected'));
  const storeReady = Boolean(s.store && s.store.ready);
  const note = $('sonar-store-note');
  let noteText = '';
  if (!storeReady) noteText = SETTINGS_REASON[s.store && s.store.reason] || SETTINGS_REASON.unavailable;
  else if (!s.sonar_base_url) noteText = 'The hub has no Sonar URL configured, so it cannot verify a token. Ask a lead to register Sonar.';
  note.textContent = noteText;
  show(note, Boolean(noteText));

  show($('sonar-connected'), Boolean(sonar.connected));
  show($('sonar-form'), !sonar.connected);
  if (sonar.connected) {
    fillFacts($('sonar-facts'), [
      ['Signed in as', (sonar.name ? sonar.name + ' · ' : '') + (sonar.email || 'unknown')],
      ['Connected', sonar.connected_at ? timeAgo(sonar.connected_at) + ' ago' : '—'],
      ['Roster check', sonar.verified ? 'email / name matches' : (s.email_linked ? 'not verified' : 'roster email not linked')],
    ]);
  }

  $('sonar-token-name').textContent = 'NOC hub - ' + s.handle;
  const link = $('sonar-link');
  if (s.sonar_base_url) {
    link.href = s.sonar_base_url + '/profile';
    link.textContent = 'your Sonar profile';
  } else {
    link.removeAttribute('href');
    link.textContent = 'your Sonar profile (address not configured)';
  }
  const canConnect = Boolean(s.can_connect) && storeReady && Boolean(s.sonar_base_url) && !sonar.connected;
  $('sonar-token').disabled = !canConnect;
  $('sonar-save').disabled = !canConnect;

  // MyMate: a personal login, verified by an actual login before it is stored.
  $('mymate-status').replaceChildren(badge(mymate.connected ? 'ok' : 'warn', mymate.connected ? 'connected' : 'not connected'));
  const mymateNote = $('mymate-store-note');
  const mymateNoteText = !storeReady
    ? (SETTINGS_REASON[s.store && s.store.reason] || SETTINGS_REASON.unavailable)
    : (!s.can_connect ? 'Only a tech or lead can connect a MyMate account.' : '');
  mymateNote.textContent = mymateNoteText;
  show(mymateNote, Boolean(mymateNoteText));
  show($('mymate-connected'), Boolean(mymate.connected));
  show($('mymate-form'), !mymate.connected);
  if (mymate.connected) {
    fillFacts($('mymate-facts'), [
      ['MyMate login', mymate.user || 'unknown'],
      ['Connected', mymate.connected_at ? timeAgo(mymate.connected_at) + ' ago' : '—'],
    ]);
  }
  const mymateCan = Boolean(s.can_connect) && storeReady && !mymate.connected;
  $('mymate-user').disabled = !mymateCan;
  $('mymate-password').disabled = !mymateCan;
  $('mymate-save').disabled = !mymateCan;

  // Google: a real incremental consent, separate from the dashboard session.
  $('google-status').replaceChildren(badge(google.connected ? 'ok' : 'warn', google.connected ? 'connected' : 'not connected'));
  const googleAvailable = Boolean(s.google_connect && s.google_connect.available);
  const googleNote = $('google-note');
  let googleNoteText = '';
  if (!storeReady) googleNoteText = SETTINGS_REASON[s.store && s.store.reason] || SETTINGS_REASON.unavailable;
  else if (!s.can_connect) googleNoteText = 'Only a tech or lead can connect a Google account.';
  else if (!googleAvailable) googleNoteText = 'The hub has no Google sign-in configured, so it cannot request your consent.';
  googleNote.textContent = googleNoteText;
  show(googleNote, Boolean(googleNoteText));
  show($('google-connected'), Boolean(google.connected));
  show($('google-form'), !google.connected);
  if (google.connected) {
    fillFacts($('google-facts'), [
      ['Google account', google.email || 'unknown'],
      ['Connected', google.connected_at ? timeAgo(google.connected_at) + ' ago' : '—'],
    ]);
  }
  $('google-connect').disabled = !(s.can_connect && googleAvailable && !google.connected);

  const body = $('shared-body');
  clear(body);
  for (const item of shared) {
    body.appendChild(el('tr', null,
      el('td', null, text(item.label)),
      el('td', { class: 'muted small' }, text(item.used_for)),
      el('td', null, badge(item.status === 'ready' ? 'ok' : 'warn',
        item.status === 'ready' ? 'ready' : item.status === 'unreachable' ? 'unreachable' : 'missing')),
      el('td', { class: 'muted small' }, text(item.note, ''))));
  }
  show($('settings-admin'), can('lead'));
}

async function renderAdmin() {
  let out;
  try {
    out = await api('/api/v1/admin/status');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    setStatus('Could not load your settings: ' + err.message);
    return;
  }
  const body = $('admin-body');
  clear(body);
  for (const row of out.rows || []) {
    body.appendChild(el('tr', null,
      el('td', null, text(row.label)),
      el('td', null, badge(row.status === 'ready' ? 'ok' : 'warn', row.status === 'pending' ? 'pending' : row.status)),
      el('td', { class: 'muted small' }, text(row.note, ''))));
  }
  const note = $('admin-restart-note');
  if (out.restart_pending) note.textContent = 'An environment change waits for the restart button below.';
  else note.textContent = 'Use after an environment change so panes and batch pick it up.';
}

async function connectSonar() {
  const input = $('sonar-token');
  const token = input.value.trim();
  show($('sonar-error'), false);
  if (!token) {
    $('sonar-error').textContent = 'Paste the token Sonar showed you.';
    show($('sonar-error'), true);
    return;
  }
  const button = $('sonar-save');
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const out = await api('/api/v1/settings/sonar', { method: 'POST', body: { token } });
    input.value = '';
    if (state.settings) state.settings.sonar = out.sonar;
    renderSettings();
    toast('Sonar connected');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('sonar-error').textContent = (err.payload && err.payload.detail) || ('Could not connect: ' + err.message);
    show($('sonar-error'), true);
  } finally {
    button.textContent = 'Connect Sonar';
    button.disabled = !(state.settings && state.settings.can_connect && state.settings.store.ready
      && state.settings.sonar_base_url && !(state.settings.sonar && state.settings.sonar.connected));
  }
}

async function disconnectSonar() {
  if (!confirm('Disconnect your Sonar token from this hub? Your panes fall back to the team token.')) return;
  show($('sonar-disconnect-error'), false);
  try {
    const out = await api('/api/v1/settings/sonar', { method: 'DELETE' });
    if (state.settings) state.settings.sonar = out.sonar;
    renderSettings();
    toast('Sonar disconnected');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('sonar-disconnect-error').textContent = (err.payload && err.payload.detail) || ('Could not disconnect: ' + err.message);
    show($('sonar-disconnect-error'), true);
  }
}

async function connectMyMate() {
  const userInput = $('mymate-user');
  const passInput = $('mymate-password');
  const user = userInput.value.trim();
  const password = passInput.value;
  show($('mymate-error'), false);
  if (!user || !password) {
    $('mymate-error').textContent = 'Enter the email and password you use for MyMate.';
    show($('mymate-error'), true);
    return;
  }
  const button = $('mymate-save');
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const out = await api('/api/v1/settings/mymate', { method: 'POST', body: { user, password } });
    passInput.value = '';
    userInput.value = '';
    if (state.settings) state.settings.mymate = out.mymate;
    renderSettings();
    toast('MyMate connected');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('mymate-error').textContent = (err.payload && err.payload.detail) || ('Could not connect: ' + err.message);
    show($('mymate-error'), true);
  } finally {
    button.textContent = 'Connect MyMate';
    button.disabled = !(state.settings && state.settings.can_connect && state.settings.store.ready
      && !(state.settings.mymate && state.settings.mymate.connected));
  }
}

async function disconnectMyMate() {
  if (!confirm('Disconnect your MyMate account from this hub? Your panes fall back to the shared account.')) return;
  show($('mymate-disconnect-error'), false);
  try {
    const out = await api('/api/v1/settings/mymate', { method: 'DELETE' });
    if (state.settings) state.settings.mymate = out.mymate;
    renderSettings();
    toast('MyMate disconnected');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('mymate-disconnect-error').textContent = (err.payload && err.payload.detail) || ('Could not disconnect: ' + err.message);
    show($('mymate-disconnect-error'), true);
  }
}

function connectGoogle() {
  location.assign('/auth/google/connect');
}

async function disconnectGoogle() {
  if (!confirm('Disconnect your Google account from this hub? Calendar and Sheets fall back to the team file.')) return;
  show($('google-disconnect-error'), false);
  try {
    const out = await api('/api/v1/settings/google', { method: 'DELETE' });
    if (state.settings) state.settings.google = out.google;
    renderSettings();
    toast('Google disconnected');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('google-disconnect-error').textContent = (err.payload && err.payload.detail) || ('Could not disconnect: ' + err.message);
    show($('google-disconnect-error'), true);
  }
}

// ---------------------------------------------------------------------------
// Team + tokens (lead only)
// ---------------------------------------------------------------------------

async function loadRoster() {
  try {
    await Promise.all([loadMembers(), loadTokens()]);
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    setStatus('Could not load the roster: ' + err.message);
  }
}

function memberSelect(values, selected, field) {
  const node = el('select', { 'data-field': field, 'aria-label': field });
  for (const value of values) {
    const option = el('option', { value, text: value });
    if (value === selected) option.selected = true;
    node.appendChild(option);
  }
  return node;
}

async function loadMembers() {
  const payload = await api('/api/v1/members');
  const body = $('members-body');
  clear(body);
  for (const member of payload.members || []) {
    const row = el('tr');
    row.dataset.handle = member.handle;
    row.appendChild(el('td', null, text(member.handle)));
    row.appendChild(el('td', null, text(member.name)));
    row.appendChild(el('td', null, memberSelect(['viewer', 'tech', 'lead'], member.role, 'role')));
    // `default` is what the role gives; the hub stores only an explicit choice.
    row.appendChild(el('td', null, memberSelect(['default', 'read', 'write', 'admin'],
      member.pane_explicit ? member.pane_scope : 'default', 'pane_scope')));
    const email = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', 'data-field': 'email', size: '24' });
    email.value = member.email || '';
    row.appendChild(el('td', null, email));
    // A personal connection belongs to that person: a lead sees only whether it is connected and can
    // remove it during offboarding. No value ever leaves the hub.
    const connectionCell = (connected, field) => {
      const cell = el('td');
      if (connected) {
        cell.append(badge('ok', 'connected'));
        cell.append(el('button', {
          type: 'button', class: 'link', text: 'disconnect',
          onclick: () => disconnectMemberConnection(member.handle, field),
        }));
      } else {
        cell.append(el('span', { class: 'muted small', text: '—' }));
      }
      return cell;
    };
    row.appendChild(connectionCell(member.sonar_connected, 'sonar'));
    row.appendChild(connectionCell(member.mymate_connected, 'mymate'));
    row.appendChild(connectionCell(member.google_connected, 'google'));
    const active = el('input', { type: 'checkbox', 'data-field': 'active', 'aria-label': 'Active' });
    active.checked = member.active !== false;
    row.appendChild(el('td', null, active));
    const actions = el('td');
    actions.appendChild(el('button', {
      type: 'button', class: 'button ghost small', text: 'Save',
      onclick: () => saveMember(row, member),
    }));
    row.appendChild(actions);
    body.appendChild(row);
  }
}

/** Save only what this lead changed, one team.py command per field, through the hub. */
async function saveMember(row, member) {
  const field = (name) => row.querySelector('[data-field="' + name + '"]');
  const body = {};
  const role = field('role').value;
  const scope = field('pane_scope').value;
  const email = field('email').value.trim();
  const active = field('active').checked;
  if (role !== member.role) body.role = role;
  if (scope !== (member.pane_explicit ? member.pane_scope : 'default')) body.pane_scope = scope;
  if (email !== (member.email || '')) body.email = email;
  if (active !== (member.active !== false)) body.active = active;
  show($('members-error'), false);
  if (!Object.keys(body).length) {
    setStatus('No changes for ' + member.handle + '.');
    return;
  }
  try {
    await api('/api/v1/members/' + encodeURIComponent(member.handle), { method: 'PATCH', body });
    await loadRoster();
    setStatus('Saved ' + member.handle + ': ' + Object.keys(body).join(', ') + '.');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('members-error').textContent = (err.payload && err.payload.detail)
      ? err.payload.detail
      : 'Could not save ' + member.handle + ': ' + err.message;
    show($('members-error'), true);
  }
}

const CONNECTION_LABEL = { sonar: 'Sonar', mymate: 'MyMate', google: 'Google' };

async function disconnectMemberConnection(handle, field) {
  const label = CONNECTION_LABEL[field] || field;
  if (!confirm('Disconnect ' + handle + '\'s personal ' + label + ' connection from this hub? Their panes fall back to the team account.')) return;
  try {
    await api('/api/v1/members/' + encodeURIComponent(handle) + '/connections/' + encodeURIComponent(field), { method: 'DELETE' });
    await loadRoster();
    setStatus('Disconnected ' + handle + ' from ' + label + '.');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('members-error').textContent = (err.payload && err.payload.detail)
      ? err.payload.detail
      : 'Could not disconnect ' + handle + ': ' + err.message;
    show($('members-error'), true);
  }
}

async function addMember() {
  const handle = $('member-handle').value.trim().toLowerCase();
  const name = $('member-name').value.trim();
  const role = $('member-role').value;
  const email = $('member-email').value.trim();
  show($('member-add-error'), false);
  if (!handle || !name) {
    $('member-add-error').textContent = 'A handle and a name are required.';
    show($('member-add-error'), true);
    return;
  }
  try {
    await api('/api/v1/members', { method: 'POST', body: { handle, name, role, email } });
    $('member-handle').value = '';
    $('member-name').value = '';
    $('member-email').value = '';
    await loadRoster();
    setStatus('Added ' + handle + ' as ' + role + '.');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    $('member-add-error').textContent = (err.payload && err.payload.detail)
      ? err.payload.detail
      : 'Could not add ' + handle + ': ' + err.message;
    show($('member-add-error'), true);
  }
}

async function loadTokens() {
  const payload = await api('/api/v1/tokens');
  const rows = (payload.tokens || []).filter((token) => token.state !== 'revoked');
  const body = $('tokens-body');
  clear(body);
  for (const record of rows) {
    const row = el('tr');
    for (const value of [text(record.id), text(record.handle), text(record.state),
      text(record.expires_at).slice(0, 10), text(record.label, '')]) {
      row.appendChild(el('td', null, value));
    }
    const actions = el('td');
    actions.appendChild(el('button', {
      type: 'button',
      class: 'link',
      text: 'revoke',
      onclick: () => revokeToken(record.id),
    }));
    row.appendChild(actions);
    body.appendChild(row);
  }
  show($('tokens-empty'), rows.length === 0);
}

async function issueToken() {
  const handle = $('token-handle').value.trim().toLowerCase();
  const label = $('token-label').value.trim();
  show($('token-error'), false);
  show($('token-once'), false);
  if (!handle) {
    $('token-error').textContent = 'A handle is required.';
    show($('token-error'), true);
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
    show($('token-error'), true);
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
    show($('token-error'), true);
  }
}

// ---------------------------------------------------------------------------
// Your agent (the pane): private ptys on the hub, one terminal per agent
// ---------------------------------------------------------------------------
// The page never stores a transcript: bytes go from a pty to the terminal and back, and closing the
// tab detaches (the hub keeps each agent's session for a couple of minutes so a reload does not lose
// work). Each agent tab has its own pty, home and WebSocket; switching tabs never ends the other one.

const PANE_THEME = {
  background: '#0b0e14', foreground: '#e7ebf2', cursor: '#4fd6c0', cursorAccent: '#0b0e14',
  selectionBackground: 'rgba(79, 214, 192, 0.24)',
  black: '#0b0e14', red: '#ff6f6f', green: '#46d39a', yellow: '#f2b455', blue: '#7aa2ff',
  magenta: '#c58cff', cyan: '#4fd6c0', white: '#e7ebf2',
  brightBlack: '#8592a6', brightRed: '#ff8f8f', brightGreen: '#6ee7b7', brightYellow: '#ffd089',
  brightBlue: '#9dbbff', brightMagenta: '#d7b0ff', brightCyan: '#7ce8d6', brightWhite: '#ffffff',
};

const PANE_EXIT_TEXT = {
  idle: 'Closed after a long idle stretch. Open a new one whenever you need it.',
  max_length: 'The session reached its maximum length. Nothing was left running.',
  detached: 'The tab was gone long enough that the hub ended the session.',
  shutdown: 'The hub restarted, so the session ended.',
  spawn_failed: 'The hub could not start the agent CLI. Ask a lead to check PANE_AGENTS on the hub.',
  exit: 'The agent CLI exited.',
};
const PANE_LAST_AGENT = 'noc.pane.agent';
const PANE_URL_RE = /https?:\/\/[^\s<>"'`\u001b]+/g;
const PANE_MOUSE_ON = /\x1b\[\?(?:1000|1002|1003)h/g;
const PANE_MOUSE_OFF = /\x1b\[\?(?:1000|1002|1003)l/g;

function paneAgentName(id) {
  if (id === 'opencode') return 'OpenCode';
  if (id === 'shared') return 'NOC agent (shared)';
  if (id === 'freebuff') return 'Freebuff';
  return String(id || 'agent').replace(/(^|-)([a-z0-9])/g, (_m, dash, ch) => (dash ? ' ' : '') + ch.toUpperCase());
}

function paneSession(id) {
  if (!state.pane.agents) state.pane.agents = {};
  if (!state.pane.agents[id]) {
    state.pane.agents[id] = {
      id, term: null, fit: null, ws: null, observer: null, host: null,
      status: 'idle', ended: false, everReady: false, opening: false, mouse: false, tail: '', workspace: '',
    };
  }
  return state.pane.agents[id];
}

function paneActive() {
  return state.pane.active ? paneSession(state.pane.active) : null;
}

function paneTone(session) {
  if (!session) return 'idle';
  if (session.status === 'ready') return 'live';
  if (session.status === 'opening') return 'busy';
  if (session.ended) return 'off';
  return 'idle';
}

/** The bar always describes the tab in front; the others keep running behind it. */
function paneSyncBar() {
  const s = paneActive();
  const info = state.pane.info || {};
  const label = $('pane-state');
  const dot = $('pane-dot');
  if (!s) {
    label.textContent = 'Not connected';
    dot.dataset.tone = 'idle';
    return;
  }
  const name = paneAgentName(s.id);
  if (s.status === 'ready') label.textContent = 'Connected · ' + name;
  else if (s.status === 'opening') label.textContent = 'Opening ' + name + '…';
  else if (s.status === 'ended') label.textContent = 'Session ended · ' + name;
  else label.textContent = 'Not connected · ' + name;
  dot.dataset.tone = paneTone(s);
  $('pane-where').textContent = s.workspace || '';
  show($('pane-end'), Boolean(s.ws) || s.status === 'ready' || s.opening);
  $('pane-copy').disabled = !s.term;
  $('pane-paste').disabled = !s.term || s.status !== 'ready';
  $('pane-link').disabled = !s.term;
  if (info.max_sessions) {
    $('pane-limits').textContent = info.active + '/' + info.max_sessions + ' open · closes after '
      + info.idle_minutes + ' min idle · ' + info.max_hours + 'h max';
  }
  const hint = $('pane-mouse');
  if (!s.term || s.status !== 'ready') {
    hint.textContent = 'Drag to select · Ctrl+Shift+C copy · Ctrl+Shift+V paste · links open on click';
  } else if (s.mouse) {
    hint.textContent = 'This app is using the mouse: click a link to open it; hold Shift and drag to '
      + 'select, then Ctrl+Shift+C (or right-click → Copy). Copy link copies the newest sign-in URL.';
  } else {
    hint.textContent = 'Drag to select · Ctrl+Shift+C copy · Ctrl+Shift+V paste · click a link to open it';
  }
  for (const button of document.querySelectorAll('#pane-tabs .pane-tab')) {
    const id = button.dataset.agent;
    const session = state.pane.agents[id];
    button.setAttribute('aria-selected', id === s.id ? 'true' : 'false');
    button.dataset.tone = paneTone(session);
  }
}

async function paneRefreshLimits() {
  if (state.pane.limitsInFlight) return;
  state.pane.limitsInFlight = true;
  try {
    const info = await api('/api/v1/pane');
    if (info && info.ok) {
      state.pane.info = { ...(state.pane.info || {}), active: info.active, max_sessions: info.max_sessions,
        mine: info.mine, mine_agents: info.mine_agents, sandboxed: info.sandboxed, home: info.home };
      paneSyncBar();
    }
  } catch (_) { /* the session itself keeps working; the count is only a label */ }
  finally { state.pane.limitsInFlight = false; }
}

function paneStaticCover(title, body, button, note) {
  $('pane-cover-title').textContent = title;
  $('pane-cover-text').textContent = body;
  show($('pane-open'), Boolean(button));
  $('pane-open').textContent = button || 'Open a session';
  $('pane-open').disabled = false;
  $('pane-cover-note').textContent = note || '';
  show($('pane-cover-note'), Boolean(note));
  show($('pane-cover'), true);
}

function paneRenderCover() {
  const s = paneActive();
  const cover = $('pane-cover');
  if (!cover) return;
  if (!s) { show(cover, false); return; }
  if (s.status === 'ready') { show(cover, false); return; }
  const name = paneAgentName(s.id);
  const fallback = s && s.ended
    ? { title: 'Session ended', body: PANE_EXIT_TEXT.exit, button: 'Start a new session', note: '' }
    : { title: 'Your own agent, your own session',
      body: s && s.shared
        ? 'The team\'s own agent account, signed in once on the hub, with the hub\'s configured NOC '
          + 'credentials in read scope: it can read devices, tickets and sheets, and post as you. It holds '
          + 'no device-write flag or exact-device binding, so a device change still needs a personal pane '
          + 'with that scope. Use it when you would rather not spend your own quota.'
        : 'A private terminal on the hub, running the team\'s agent CLI in a directory only you can see. '
          + 'Nothing it shows is stored on the hub and no other tech can attach to it.',
      button: 'Open ' + name, note: '' };
  const coverData = s && s.cover ? s.cover : fallback;
  // The title carries the state, so "it failed" does not look the same as "it is starting".
  cover.dataset.state = s.opening ? 'opening' : (s.ended ? 'ended' : 'idle');
  $('pane-cover-title').textContent = coverData.title;
  $('pane-cover-text').textContent = coverData.body;
  const open = $('pane-open');
  show(open, Boolean(coverData.button));
  open.textContent = coverData.button || 'Open a session';
  open.disabled = Boolean(s && s.opening);
  const noteNode = $('pane-cover-note');
  noteNode.textContent = coverData.note || '';
  show(noteNode, Boolean(coverData.note));
  show(cover, true);
}

function paneSetCover(title, body, button, note) {
  const s = paneActive();
  if (!s) { paneStaticCover(title, body, button, note); return; }
  s.cover = { title, body, button, note };
  paneRenderCover();
}

function paneFit() {
  const s = paneActive();
  if (!s || !s.term || !s.fit) return;
  if ($('view-agent').hidden || s.host.hidden) return;
  try { s.fit.fit(); } catch (_) { /* the frame is not laid out yet */ }
}

function paneBuildTabs() {
  const tabs = $('pane-tabs');
  clear(tabs);
  const info = state.pane.info || {};
  if (!info.enabled) return;
  for (const agent of (info.agents || [])) {
    const session = state.pane.agents[agent.id];
    const label = agent.label || paneAgentName(agent.id);
    const children = [el('span', { class: 'tab-dot', 'aria-hidden': 'true' }), el('span', { text: label })];
    // The shared tab is the team's own account: say so on the tab, not only in the cover text.
    if (agent.shared) children.push(el('span', { class: 'tab-badge', text: 'read-only' }));
    tabs.appendChild(el('button', {
      type: 'button',
      class: 'pane-tab',
      role: 'tab',
      'aria-selected': state.pane.active === agent.id ? 'true' : 'false',
      'data-agent': agent.id,
      'data-tone': paneTone(session),
      title: agent.shared
        ? 'The team account, signed in once on the hub. Uses the hub\'s read-only NOC credentials in the sandbox: no device writes.'
        : undefined,
      onclick: () => paneSelect(agent.id, { connect: true }),
    }, ...children));
  }
}

function paneSelect(id, opts) {
  const agents = (state.pane.info && state.pane.info.agents) || [];
  if (!agents.some((agent) => agent.id === id)) return;
  state.pane.active = id;
  try { sessionStorage.setItem(PANE_LAST_AGENT, id); } catch (_) { /* private mode */ }
  for (const [agentId, session] of Object.entries(state.pane.agents)) {
    if (session.host) show(session.host, agentId === id);
  }
  paneBuildTabs();
  paneRenderCover();
  paneSyncBar();
  paneFit();
  const s = paneSession(id);
  if (s.term && s.status === 'ready') s.term.focus();
  if (opts && opts.connect && !s.ended && !s.opening && !(s.ws && s.ws.readyState <= 1)) paneConnect(id);
}

/** A line's text, with xterm's soft-wrapped continuations joined so a long sign-in URL stays whole. */
function paneBufferLines(term) {
  const buffer = term.buffer.active;
  const lines = [];
  for (let i = 0; i < buffer.length; i += 1) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines;
}

function paneTrimUrl(raw) {
  let url = String(raw || '');
  for (;;) {
    const last = url[url.length - 1];
    if (!last || !'.,;:!?]}'.includes(last)) break;
    if (last === ')' && (url.split('(').length >= url.split(')').length)) break;
    url = url.slice(0, -1);
  }
  return url;
}

function paneUrls(term) {
  const seen = new Set();
  const out = [];
  for (const line of paneBufferLines(term)) {
    for (const match of line.matchAll(PANE_URL_RE)) {
      const url = paneTrimUrl(match[0]);
      if (url.length < 9 || seen.has(url)) continue;
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

function paneCopySelection() {
  const s = paneActive();
  if (!s || !s.term) return;
  const text = s.term.getSelection();
  if (!text) {
    toast('Select some text first — drag, or hold Shift and drag when the app uses the mouse');
    return;
  }
  copyText(text).then((ok) => toast(ok ? 'Copied ' + text.length + ' characters' : 'Copy failed; select it by hand'));
}

function paneCopyLink() {
  const s = paneActive();
  if (!s || !s.term) return;
  const urls = paneUrls(s.term);
  const url = urls[urls.length - 1];
  if (!url) { toast('No link on screen yet'); return; }
  let host = url;
  try { host = new URL(url).host || url; } catch (_) { /* keep the text */ }
  copyText(url).then((ok) => toast(ok ? 'Copied the newest link (' + host + ')' : 'Copy failed; use the terminal selection'));
}

async function panePaste() {
  const s = paneActive();
  if (!s || !s.term) return;
  if (s.status !== 'ready') { toast('Open a session first'); return; }
  s.term.focus();
  try {
    const text = await navigator.clipboard.readText();
    if (text) s.term.paste(text);
  } catch (_) {
    toast('The browser blocked clipboard read — press Ctrl+Shift+V (Cmd+V) to paste');
  }
}

function paneOpenUrl(url) {
  let parsed = null;
  try { parsed = new URL(url); } catch (_) { return; }
  if (!['http:', 'https:'].includes(parsed.protocol) || url.length > 2048) return;
  window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
}

function paneCloseMenu() {
  const menu = document.querySelector('.pane-menu');
  if (menu) menu.remove();
}

function paneMenu(event) {
  event.preventDefault();
  paneCloseMenu();
  const s = paneActive();
  if (!s || !s.term) return;
  const menu = el('div', { class: 'pane-menu', role: 'menu' });
  menu.appendChild(el('p', { class: 'menu-note', text: 'Terminal' }));
  const item = (label, action) => el('button', {
    type: 'button', role: 'menuitem', text: label,
    onclick: () => { paneCloseMenu(); action(); },
  });
  menu.appendChild(item('Copy selection', paneCopySelection));
  menu.appendChild(item('Paste', panePaste));
  menu.appendChild(item('Select all', () => { s.term.selectAll(); s.term.focus(); }));
  menu.appendChild(item('Copy newest link', paneCopyLink));
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const x = Math.max(6, Math.min(event.clientX, window.innerWidth - rect.width - 8));
  const y = Math.max(6, Math.min(event.clientY, window.innerHeight - rect.height - 8));
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  const dismiss = (event2) => {
    if (menu.contains(event2.target)) return;
    paneCloseMenu();
    document.removeEventListener('pointerdown', dismiss, true);
  };
  setTimeout(() => document.addEventListener('pointerdown', dismiss, true), 0);
}

function paneRegisterLinks(term) {
  if (typeof term.registerLinkProvider !== 'function') return;
  term.registerLinkProvider({
    provideLinks(lineNumber, callback) {
      const buffer = term.buffer.active;
      const line = buffer.getLine(lineNumber - 1);
      if (!line) { callback(undefined); return; }
      const text = line.translateToString(true);
      const links = [];
      for (const match of text.matchAll(PANE_URL_RE)) {
        const url = paneTrimUrl(match[0]);
        if (url.length < 9) continue;
        const start = match.index || 0;
        links.push({
          range: { start: { x: start + 1, y: lineNumber }, end: { x: start + url.length, y: lineNumber } },
          text: url,
          decorations: { underline: true, pointerCursor: true },
          activate: () => paneOpenUrl(url),
        });
      }
      callback(links.length ? links : undefined);
    },
  });
}

/**
 * The TUI's "press c to copy the link" writes an OSC 52 clipboard escape, and xterm deliberately
 * ignores that sequence. Handling it here is what makes that key work in the browser.
 */
function paneRegisterClipboard(term) {
  if (!term.parser || typeof term.parser.registerOscHandler !== 'function') return;
  term.parser.registerOscHandler(52, (data) => {
    try {
      const text = String(data || '');
      const semi = text.indexOf(';');
      const payload = semi >= 0 ? text.slice(semi + 1) : text;
      if (!payload || payload === '?') return true;
      const binary = atob(payload.replace(/\s+/g, ''));
      if (binary.length > 100000) return true;
      const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
      const decoded = new TextDecoder().decode(bytes);
      if (!decoded) return true;
      copyText(decoded).then((ok) => { if (ok) toast('Copied from the terminal'); });
    } catch (_) { /* a malformed escape is the app's problem, not the page's */ }
    return true;
  });
}

function paneKeys(term) {
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true;
    const key = String(event.key || '').toLowerCase();
    const mod = event.ctrlKey || event.metaKey;
    if (mod && event.shiftKey && key === 'c') { paneCopySelection(); return false; }
    if (mod && event.shiftKey && key === 'v') { panePaste(); return false; }
    if (event.metaKey && !event.shiftKey && key === 'c') { paneCopySelection(); return false; }
    if (event.metaKey && !event.shiftKey && key === 'v') { panePaste(); return false; }
    return true;
  });
}

function paneTrackMouse(session, chunk) {
  session.tail = (session.tail + chunk).slice(-2000);
  const enabled = [...session.tail.matchAll(PANE_MOUSE_ON)].pop();
  const disabled = [...session.tail.matchAll(PANE_MOUSE_OFF)].pop();
  const on = Boolean(enabled && (!disabled || enabled.index > disabled.index));
  if (on !== session.mouse) {
    session.mouse = on;
    if (state.pane.active === session.id) paneSyncBar();
  }
}

function paneTerminal(id) {
  const session = paneSession(id);
  if (session.term) return session.term;
  if (typeof Terminal === 'undefined' || typeof FitAddon === 'undefined') return null;
  const host = el('div', {
    class: 'pane-term', id: 'pane-term-' + id, role: 'application',
    'aria-label': paneAgentName(id) + ' agent session', 'data-agent': id,
  });
  show(host, state.pane.active === id);
  $('pane-terms').appendChild(host);
  const term = new Terminal({
    theme: PANE_THEME,
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.2,
    letterSpacing: 0,
    cursorBlink: true,
    scrollback: 8000,
    convertEol: false,
    allowTransparency: false,
    macOptionIsMeta: true,
    rightClickSelectsWord: false,
    scrollOnUserInput: true,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  // The canvas renderer, not the DOM one: this page's CSP forbids inline styles, and the DOM renderer
  // paints cell colours with them. Canvas keeps the strict CSP and draws colours properly.
  if (typeof CanvasAddon !== 'undefined' && CanvasAddon.CanvasAddon) {
    try { term.loadAddon(new CanvasAddon.CanvasAddon()); } catch (_) { /* fall back to the DOM renderer */ }
  }
  term.onData((data) => {
    const ws = session.ws;
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'i', d: data }));
  });
  term.onResize(({ cols, rows }) => {
    const ws = session.ws;
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'r', c: cols, r: rows }));
  });
  term.onSelectionChange(() => {
    if (state.pane.active === id) paneSyncBar();
  });
  paneRegisterLinks(term);
  paneRegisterClipboard(term);
  paneKeys(term);
  host.addEventListener('mousedown', () => { if (state.pane.active === id) term.focus(); });
  host.addEventListener('contextmenu', paneMenu);
  host.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    if (state.pane.active === id) panePaste();
  });
  if (typeof ResizeObserver !== 'undefined') {
    session.observer = new ResizeObserver(() => { if (state.pane.active === id) paneFit(); });
    session.observer.observe(host);
  }
  session.term = term;
  session.fit = fit;
  session.host = host;
  return term;
}

function paneConnect(id) {
  const session = paneSession(id);
  if (session.ws && session.ws.readyState <= 1) return;
  const term = paneTerminal(id);
  if (!term) {
    paneSetCover('This browser cannot draw the terminal',
      'The pane needs a current browser with WebSocket and canvas support.', null);
    return;
  }
  if (session.ended) return;
  session.opening = true;
  session.status = 'opening';
  session.cover = { title: 'Opening ' + paneAgentName(id) + '…',
    body: 'Starting a private terminal on the hub. It runs as you, in your own directory.', button: null, note: '' };
  if (state.pane.active === id) { paneRenderCover(); paneSyncBar(); }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws;
  try {
    ws = new WebSocket(proto + '//' + location.host + '/ws/pane?agent=' + encodeURIComponent(id));
  } catch (err) {
    session.opening = false;
    session.status = 'idle';
    session.cover = { title: 'Could not open a session', body: 'The browser refused the WebSocket: ' + err.message, button: 'Try again', note: '' };
    if (state.pane.active === id) paneRenderCover();
    return;
  }
  session.ws = ws;

  ws.addEventListener('message', (message) => {
    let frame = null;
    try { frame = JSON.parse(message.data); } catch (_) { return; }
    if (!frame || typeof frame !== 'object') return;
    if (frame.t === 'd' && typeof frame.d === 'string') {
      session.opening = false;
      term.write(frame.d);
      paneTrackMouse(session, frame.d);
      return;
    }
    if (frame.t === 'ready') {
      session.opening = false;
      session.status = 'ready';
      session.ended = false;
      session.shared = Boolean(frame.shared);
      session.everReady = true;
      session.workspace = frame.workspace || '';
      session.cover = null;
      if (state.pane.active === id) {
        paneRenderCover();
        paneSyncBar();
        paneFit();
        term.focus();
        void paneRefreshLimits();
      }
      return;
    }
    if (frame.t === 'notice') {
      session.cover = { title: 'Session ending', body: frame.detail || 'The hub is closing this session.', button: null, note: '' };
      if (state.pane.active === id) { paneRenderCover(); paneSyncBar(); }
      return;
    }
    if (frame.t === 'exit') {
      const reason = frame.reason || 'exit';
      session.ended = true;
      session.status = 'ended';
      session.opening = false;
      const codeNote = reason === 'exit' && Number.isFinite(frame.code) && frame.code !== 0 ? ` It exited with code ${frame.code}.` : '';
      session.cover = {
        title: 'Session ended',
        body: (PANE_EXIT_TEXT[reason] || 'The session ended.') + codeNote + ' Your directory and anything you saved in it are still yours.',
        button: 'Start a new session',
        note: reason === 'shutdown' ? 'The hub is restarting; wait a moment first.' : '',
      };
      if (state.pane.active === id) { paneRenderCover(); paneSyncBar(); }
    }
  });

  ws.addEventListener('close', (event) => {
    if (session.ws !== ws) return;
    session.ws = null;
    session.opening = false;
    if (state.view !== 'agent' || state.pane.active !== id) return;
    if (event.code === 4001) return; // replaced by a newer tab; that tab owns the session now
    if (session.status === 'ended') return;
    session.ended = true;
    session.status = 'ended';
    session.cover = {
      title: 'Disconnected',
      body: 'The connection to your session dropped. Opening again reattaches the same session if it is still there.',
      button: 'Reconnect', note: '',
    };
    paneRenderCover();
    paneSyncBar();
  });
  ws.addEventListener('error', () => { /* close follows and carries the story */ });
}

function panePrompt() {
  const input = $('pane-input');
  if (!input) return;
  const text = String(input.value || '').trim();
  if (!text) return;
  const session = paneActive();
  const ws = session && session.ws;
  if (!ws || ws.readyState !== 1) {
    toast('Open a session first, then send this');
    return;
  }
  ws.send(JSON.stringify({ t: 'i', d: text + '\r' }));
  input.value = '';
  state.pane.prefill = null;
  if (session.term) session.term.focus();
}

/** Hand a board plan into the composer, ready for Send. */
function panePrefill(text) {
  state.pane.prefill = text;
  const input = $('pane-input');
  if (input) input.value = text;
}

async function renderAgent() {
  if (!can('tech')) return;
  if (!state.pane.info) {
    try {
      state.pane.info = await api('/api/v1/pane');
    } catch (err) {
      if (err.message === 'unauthorized' || err.message === 'not_registered') return;
      state.pane.info = { enabled: false, reason: 'unreachable', agents: [] };
    }
  }
  const info = state.pane.info;
  const agents = info.agents || [];
  $('pane-where').textContent = '';
  if (!info.enabled) {
    $('pane-tabs').replaceChildren();
    $('pane-state').textContent = 'Unavailable';
    $('pane-dot').dataset.tone = 'off';
    paneSetCover('The agent pane is closed on this hub',
      info.reason === 'disabled'
        ? 'A lead turns it on with PANE_ENABLED=1 in the hub configuration, then restarts the service.'
        : 'The hub is missing its terminal support (' + info.reason + '). Ask a lead to check the pane checks in the hub log.',
      null);
    return;
  }
  $('pane-limits').textContent = info.active + '/' + info.max_sessions + ' open · closes after '
    + info.idle_minutes + ' min idle · ' + info.max_hours + 'h max';
  const foot = $('pane-foot');
  if (foot) {
    foot.textContent = 'Runs as you' + (info.home ? ' in ' + info.home : '')
      + ': your own home and workspace, your own agent login, your own model context. It cannot change'
      + " devices — the write flags and the credential passphrase are never in a pane's environment —"
      + ' and the hub records when a session opened and closed, not what you typed.'
      + ' Sign in inside the terminal: links are clickable, and Copy link copies the newest URL on screen.';
  }
  const stored = (() => { try { return sessionStorage.getItem(PANE_LAST_AGENT); } catch (_) { return null; } })();
  const wanted = agents.some((agent) => agent.id === stored) ? stored
    : (agents.some((agent) => agent.id === info.default_agent) ? info.default_agent : (agents[0] && agents[0].id));
  if (!state.pane.active || !agents.some((agent) => agent.id === state.pane.active)) state.pane.active = wanted;
  if (state.pane.prefill && $('pane-input') && !$('pane-input').value) $('pane-input').value = state.pane.prefill;
  paneBuildTabs();
  paneSelect(state.pane.active, { connect: false });
  const session = paneActive();
  if (session && !session.ended && !session.opening && !session.ws) paneConnect(session.id);
}

async function paneEnd() {
  const session = paneActive();
  try {
    await api('/api/v1/pane/close' + (session ? '?agent=' + encodeURIComponent(session.id) : ''), { method: 'POST' });
    void paneRefreshLimits();
  } catch (err) {
    if (err.message !== 'unauthorized' && err.message !== 'not_registered') toast('Could not end the session: ' + err.message);
  }
}

function paneTeardown() {
  for (const session of Object.values(state.pane.agents || {})) {
    if (session.ws) { try { session.ws.close(); } catch (_) { /* already closed */ } }
    if (session.observer) { try { session.observer.disconnect(); } catch (_) { /* gone */ } }
    if (session.term) { try { session.term.dispose(); } catch (_) { /* gone */ } }
    if (session.host) session.host.remove();
  }
  paneCloseMenu();
  state.pane = { info: null, active: null, agents: {}, prefill: null };
  $('pane-terms').replaceChildren();
  $('pane-tabs').replaceChildren();
  $('pane-where').textContent = '';
  $('pane-limits').textContent = '';
}

// ---------------------------------------------------------------------------
// Boards: shared cards for one incident, and a plan you can hand to your agent
// ---------------------------------------------------------------------------

const ROLE_NAMES = { viewer: 'Viewer', tech: 'NOC tech', lead: 'Lead' };
function roleName(id) {
  return ROLE_NAMES[id] || String(id).replace(/^./, (c) => c.toUpperCase());
}

/** Writes follow the board's own answer, so a community board is open to a viewer too. */
function boardCanWrite() {
  const board = state.board.board;
  if (board && board.access) return !!board.access.write;
  return !!state.who && (state.who.role === 'tech' || state.who.role === 'lead');
}

function boardCanCreate() {
  return !!state.who;
}

/** Role checkboxes for a visibility control, so every board picker looks the same. */
function boardRoleChecks(box, selected, onToggle) {
  clear(box);
  for (const role of state.board.roles || []) {
    const input = el('input', { type: 'checkbox', value: role });
    input.checked = (selected || []).includes(role);
    if (onToggle) input.addEventListener('change', onToggle);
    box.append(el('label', { class: 'board-role' }, input, el('span', null, roleName(role))));
  }
}

function boardAudienceText(board) {
  if (!board) return '';
  if (board.scope !== 'restricted') return 'Everyone signed in';
  const names = (board.audience || []).map(roleName);
  return 'Only ' + (names.length ? names.join(' + ') : 'nobody yet') + ' (leads always)';
}

function boardSelectedRoles(box) {
  return Array.from(box.querySelectorAll('input[type=checkbox]'))
    .filter((input) => input.checked)
    .map((input) => input.value);
}

function boardStreamStop() {
  const stream = state.board.stream;
  state.board.stream = null;
  if (stream) {
    try { stream.close(); } catch (_) { /* already closed */ }
  }
}

function boardClose() {
  boardStreamStop();
  if (window.BoardCanvas) BoardCanvas.destroy();
  state.board.board = null;
  state.board.inspector = null;
  state.board.people = [];
  state.board.busy = false;
  state.board.pendingRefresh = false;
}

async function renderBoard(boardId) {
  if (boardId) state.board.id = String(boardId);
  show($('board-new'), boardCanCreate());
  try {
    const data = await api('/api/v1/boards');
    state.board.list = data.boards || [];
    state.board.roles = data.roles || [];
    state.board.actions = data.actions || [];
    state.board.templates = data.templates || [];
    if (!state.board.createRolesReady) {
      // The create form's audience boxes are built once, from the roles this hub knows about.
      const scope = $('board-scope');
      scope.addEventListener('change', () => {
        show($('board-roles'), scope.value === 'restricted');
      });
      state.board.createRolesReady = true;
    }
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    state.board.list = [];
  }
  if (!state.board.id && state.board.list.length) state.board.id = state.board.list[0].id;
  if (state.board.id) await boardLoad();
  // A board that vanished (or was hidden from this role) must not stay selected.
  if (!state.board.board) state.board.id = null;
  boardRoleChecks($('board-roles'), ['tech']);
  show($('board-roles'), $('board-scope') && $('board-scope').value === 'restricted');
  paintBoardList();
  paintBoard();
  if (state.board.id) boardStream();
}

async function boardLoad() {
  try {
    const data = await api('/api/v1/boards/' + encodeURIComponent(state.board.id));
    state.board.board = data.board || null;
    if (state.board.inspector && !(state.board.board && state.board.board.nodes.some((node) => node.id === state.board.inspector))) {
      state.board.inspector = null;
    }
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    if (err.message === 'not_found' || err.message === 'unknown_board') {
      state.board.board = null;
      state.board.id = null;
    }
  }
}

/** One event stream per board: anyone's change refetches, so two people see one truth. */
function boardStream() {
  boardStreamStop();
  if (!state.board.id || typeof EventSource === 'undefined') return;
  const stream = new EventSource('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/stream');
  state.board.stream = stream;
  stream.addEventListener('board', async () => {
    if (state.board.busy) { state.board.pendingRefresh = true; return; }
    await boardLoad();
    paintBoardList();
    paintBoard();
  });
  stream.addEventListener('presence', (message) => {
    let payload = null;
    try { payload = JSON.parse(message.data); } catch (_) { return; }
    const list = payload && Array.isArray(payload.people) ? payload.people : [];
    state.board.people = list;
    if (window.BoardCanvas) BoardCanvas.setPresence(list, state.who.handle);
  });
  stream.addEventListener('error', () => { /* the browser reconnects on its own */ });
}

async function boardSelect(id) {
  if (state.board.id === id) return;
  boardClose();
  state.board.id = id;
  await boardLoad();
  paintBoardList();
  paintBoard();
  boardStream();
}

function paintBoardList() {
  const list = $('board-list');
  if (!list) return;
  clear(list);
  const count = $('board-count');
  const total = state.board.list.length;
  if (count) {
    count.textContent = total ? total + ' board' + (total === 1 ? '' : 's') : '';
    show(count, total > 0);
  }
  for (const item of state.board.list) {
    list.append(el('button', {
      type: 'button',
      class: 'board-item' + (item.id === state.board.id ? ' active' : ''),
      onclick: () => boardSelect(item.id),
    }, el('span', { class: 'board-item-title', text: item.title }),
      el('span', { class: 'muted small', text: (item.scope === 'restricted' ? 'Private · ' : '')
        + (item.site ? item.site + ' · ' : '') + (item.items !== undefined ? item.items : item.cards) + ' items · ' + timeAgo(item.updated_at) })));
  }
  // Only a tech or lead has a pane to hand the plan to.
  show($('board-handoff-box'), !!state.board.board && !!state.who && (state.who.role === 'tech' || state.who.role === 'lead'));
}

function paintBoard() {
  const board = state.board.board;
  const host = $('board-canvas-host');
  show($('board-empty'), !state.board.list.length && !board);
  show(host, !!board);
  if (!board) {
    $('board-name').textContent = 'No board yet';
    $('board-meta').textContent = 'Pick a board, or make one for the ticket you are working.';
    show($('board-vis'), false);
    show($('board-vis-edit'), false);
    show($('board-vis-panel'), false);
    show($('board-inspector'), false);
    return;
  }
  $('board-name').textContent = board.title;
  $('board-meta').textContent = (board.site ? board.site + ' · ' : '') + 'started by ' + board.created_by + ' · edited ' + timeAgo(board.updated_at) + ' ago';
  const label = $('board-vis');
  if (label) {
    label.textContent = boardAudienceText(board);
    label.className = 'board-badge' + (board.scope === 'restricted' ? ' locked' : '');
    show(label, true);
  }
  const visEdit = $('board-vis-edit');
  if (visEdit) show(visEdit, !!(board.access && board.access.manage));
  show($('board-handoff-box'), !!state.who && (state.who.role === 'tech' || state.who.role === 'lead'));

  if (window.BoardCanvas && host) {
    BoardCanvas.mount(host, {
      me: state.who.handle,
      canWrite: boardCanWrite(),
      actions: state.board.actions,
      ticketUrl: sonarTicketUrl,
      onSelect: boardSelectNode,
      onAdd: boardAddNode,
      onPatch: boardPatchNode,
      onConnect: boardConnect,
      onRun: boardRunNode,
      onPresence: boardSendPresence,
      onView: boardSaveView,
      onBusy: (value) => { state.board.busy = Boolean(value); },
    });
    BoardCanvas.setBoard(board, {
      canWrite: boardCanWrite(),
      people: state.board.people,
      editingId: state.board.inspector,
    });
  }
  paintInspector();
}

/** The right-hand inspector: the one place a node's text, data and action are edited. */
function paintInspector() {
  const panel = $('board-inspector');
  if (!panel) return;
  const board = state.board.board;
  const node = board && state.board.inspector ? board.nodes.find((entry) => entry.id === state.board.inspector) : null;
  if (!board || !node) {
    panel.hidden = true;
    panel.replaceChildren();
    return;
  }
  const write = boardCanWrite();
  const draft = state.board.draft && state.board.draft.id === node.id ? state.board.draft : null;
  const value = (key, fallback) => (draft && draft[key] !== undefined ? draft[key] : (fallback === undefined ? '' : fallback));
  const typeLabel = { note: 'Note', ticket: 'Ticket', site: 'Site', action: 'Action', group: 'Lane' }[node.type] || node.type;
  clear(panel);
  panel.hidden = false;

  const head = el('div', { class: 'card-head board-inspector-head' },
    el('h2', null, typeLabel),
    el('button', { type: 'button', class: 'link', text: 'close', onclick: () => boardSelectNode(null) }));
  panel.appendChild(head);
  panel.appendChild(el('p', { class: 'muted small board-inspector-meta', text: node.author + ' · revision ' + node.rev }));

  const title = el('input', { type: 'text', maxlength: '120', placeholder: node.type === 'group' ? 'Lane name' : 'Title (optional)', value: value('title', node.title) });
  const text = el('textarea', { class: 'board-input', rows: '5', maxlength: '2000', placeholder: 'What did you find, suspect, or do next?' });
  text.value = value('text', node.text);

  const markEditing = () => {
    state.board.draft = { id: node.id, title: title.value, text: text.value };
    // A half-typed sentence does not need a refetch; hold the board still until Save or Cancel.
    state.board.busy = true;
    if (state.board.inspectorEditing !== node.id) {
      state.board.inspectorEditing = node.id;
      if (window.BoardCanvas) BoardCanvas.setEditing(node.id);
    }
  };
  title.addEventListener('input', markEditing);
  text.addEventListener('input', markEditing);

  const fields = el('div', { class: 'board-fields' }, title, text);
  let actionSelect = null;
  let ticketField = null;
  let siteField = null;
  let messageField = null;
  let actionParams = {};

  if (node.type === 'ticket') {
    ticketField = el('input', { type: 'text', maxlength: '64', placeholder: 'ticket id, e.g. 123456', value: value('ticket', (node.data && node.data.ticket_id) || '') });
    ticketField.addEventListener('input', markEditing);
    fields.appendChild(el('label', { class: 'board-field' }, el('span', { class: 'muted small', text: 'Ticket' }), ticketField));
  }
  if (node.type === 'site') {
    siteField = el('input', { type: 'text', maxlength: '60', placeholder: 'tower site', value: value('site', (node.data && node.data.site) || '') });
    siteField.addEventListener('input', markEditing);
    fields.appendChild(el('label', { class: 'board-field' }, el('span', { class: 'muted small', text: 'Site' }), siteField));
  }
  if (node.type === 'action') {
    actionSelect = el('select', { 'aria-label': 'Action' });
    for (const action of state.board.actions || []) {
      actionSelect.appendChild(el('option', { value: action.id, text: action.label + ' · ' + action.hint }));
    }
    actionSelect.value = value('action', (node.data && node.data.action) || (state.board.actions[0] && state.board.actions[0].id) || '');
    const current = (state.board.actions || []).find((action) => action.id === actionSelect.value);
    const params = (node.data && node.data.params) || {};
    actionParams = {};
    for (const key of (current && current.params) || []) {
      const draftValue = draft && draft.params && draft.params[key] !== undefined ? draft.params[key] : params[key];
      const input = el('input', { type: 'text', maxlength: key === 'message' ? '400' : '64', placeholder: key === 'message' ? 'one short line for the NOC Chat' : key, value: draftValue === undefined || draftValue === null ? '' : draftValue });
      input.addEventListener('input', markEditing);
      actionParams[key] = input;
      fields.appendChild(el('label', { class: 'board-field' }, el('span', { class: 'muted small', text: key }), input));
    }
    actionSelect.addEventListener('change', () => {
      // Keep what is already typed, including this form's params, across the re-render.
      const params = {};
      for (const [key, input] of Object.entries(actionParams)) params[key] = input.value;
      state.board.draft = { id: node.id, title: title.value, text: text.value, action: actionSelect.value, params };
      paintInspector();
    });
    fields.appendChild(el('label', { class: 'board-field' }, el('span', { class: 'muted small', text: 'Action' }), actionSelect));
    if (current && current.role === 'tech') {
      fields.appendChild(el('p', { class: 'muted small', text: 'A tech confirms this one; it posts to the NOC Chat when you press Run.' }));
    }
  }
  panel.appendChild(fields);

  if (node.result) {
    const result = el('div', { class: 'board-inspector-result' + (node.result.ok ? '' : ' bad') });
    result.append(el('strong', null, node.result.title || (node.result.ok ? 'Done' : 'Failed')),
      el('p', null, node.result.summary || ''),
      el('span', { class: 'muted small', text: (node.result.by ? 'by ' + node.result.by + ' · ' : '') + timeAgo(node.result.at) + ' ago' }));
    panel.appendChild(result);
  }

  const collect = () => {
    const patch = { title: title.value, text: text.value };
    if (ticketField) patch.data = { ticket_id: ticketField.value };
    if (siteField) patch.data = { site: siteField.value };
    if (actionSelect) {
      const params = {};
      for (const [key, input] of Object.entries(actionParams)) params[key] = input.value;
      patch.data = { action: actionSelect.value, params };
    }
    return patch;
  };

  if (write) {
    const save = el('button', { type: 'button', class: 'button small', text: 'Save' });
    save.addEventListener('click', async () => {
      save.disabled = true;
      const ok = await boardPatchNode(node, collect());
      // Either way the held-back stream updates are released and the fresh node is shown.
      state.board.draft = null;
      state.board.inspectorEditing = null;
      if (window.BoardCanvas) BoardCanvas.setEditing(null);
      boardEndEditing();
      paintInspector();
      save.disabled = false;
    });
    const actions = el('div', { class: 'board-inspector-actions' }, save);

    if (node.type === 'group') {
      const copyName = el('input', { type: 'text', maxlength: '120', placeholder: 'New lane name', value: 'Copy of ' + (node.title || 'lane') });
      const copy = el('button', { type: 'button', class: 'button small ghost', text: 'Duplicate lane' });
      copy.addEventListener('click', async () => {
        copy.disabled = true;
        await boardDuplicateNode(node, copyName.value.trim() || ('Copy of ' + node.title));
        copy.disabled = false;
      });
      actions.appendChild(copy);
      panel.appendChild(copyName);
    } else {
      const duplicate = el('button', { type: 'button', class: 'button small ghost', text: 'Duplicate' });
      duplicate.addEventListener('click', () => boardDuplicateNode(node, ''));
      actions.appendChild(duplicate);
    }

    const remove = el('button', { type: 'button', class: 'button small ghost board-remove', text: node.type === 'group' ? 'Remove lane' : 'Remove' });
    remove.addEventListener('click', async () => {
      const message = node.type === 'group' ? 'Remove this lane and every note in it?' : 'Remove this from the board?';
      if (!confirm(message)) return;
      remove.disabled = true;
      await boardDeleteNode(node);
    });
    actions.appendChild(remove);
    panel.appendChild(actions);
  } else {
    panel.appendChild(el('p', { class: 'muted small', text: 'You can read this board, but not change it.' }));
  }

  if (node.type === 'action') {
    const run = el('button', { type: 'button', class: 'button small', text: 'Run this action' });
    run.disabled = !write;
    run.addEventListener('click', () => boardRunNode(node));
    panel.appendChild(run);
  }
}

function boardSelectNode(node) {
  const id = node ? node.id : null;
  if (state.board.inspector !== id) {
    state.board.draft = null;
    state.board.inspectorEditing = null;
    if (window.BoardCanvas) BoardCanvas.setEditing(null);
    boardEndEditing();
  }
  state.board.inspector = id;
  paintInspector();
}

/** After an inspector edit or a drag: let the held-back stream updates through. */
function boardEndEditing() {
  state.board.busy = false;
  const pending = state.board.pendingRefresh;
  state.board.pendingRefresh = false;
  if (pending) boardRefresh();
}

async function boardRefresh() {
  try {
    const data = await api('/api/v1/boards');
    state.board.list = data.boards || [];
  } catch (_) { /* keep the last list */ }
  await boardLoad();
  paintBoardList();
  paintBoard();
}

async function boardAddNode(input) {
  if (!state.board.id) return;
  const body = Object.assign({}, input);
  if (body.type === 'group' && !body.title) body.title = 'New lane';
  if (body.type === 'ticket') {
    body.title = body.title || 'Ticket';
    body.data = { ticket_id: '' };
  }
  if (body.type === 'site') {
    body.title = body.title || 'Site';
    body.data = { site: '' };
  }
  if (body.type === 'action') {
    const first = (state.board.actions || [])[0];
    body.data = { action: first ? first.id : '', params: {} };
  }
  try {
    const out = await api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/nodes', { method: 'POST', body });
    if (out.node) {
      state.board.inspector = out.node.id;
      state.board.draft = null;
      if (window.BoardCanvas) BoardCanvas.select(out.node.id);
    }
    await boardRefresh();
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    toast(err.message === 'text_required' ? 'Give it a line of text first' : 'Not added: ' + err.message);
  }
}

/** One write path for the inspector, a drag, a lane drop and a resize. */
async function boardPatchNode(node, patch) {
  if (!node || !state.board.id) return false;
  const body = Object.assign({ rev: node.rev + 1 }, patch);
  try {
    await api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/nodes/' + encodeURIComponent(node.id), { method: 'PATCH', body });
    await boardRefresh();
    return true;
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return false;
    if (err.message === 'stale') toast('Someone edited that first; showing their version');
    else toast('Not saved: ' + err.message);
    await boardRefresh();
    return false;
  }
}

async function boardDeleteNode(node) {
  if (!node) return;
  try {
    await api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/nodes/' + encodeURIComponent(node.id) + '?rev=' + (node.rev + 1), { method: 'DELETE' });
    state.board.inspector = null;
    state.board.draft = null;
    await boardRefresh();
    toast('Removed');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    toast('Not removed: ' + err.message);
    await boardRefresh();
  }
}

async function boardDuplicateNode(node, title) {
  if (!node) return;
  try {
    const out = await api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/nodes/' + encodeURIComponent(node.id) + '/duplicate', {
      method: 'POST',
      body: title ? { title, dx: 380, dy: 0 } : { dx: 40, dy: 40 },
    });
    if (out.node) {
      state.board.inspector = out.node.id;
      state.board.draft = null;
      if (window.BoardCanvas) BoardCanvas.select(out.node.id);
    }
    await boardRefresh();
    toast(Array.isArray(out.copied) && out.copied.length ? 'Lane copied with ' + out.copied.length + ' notes' : 'Copied');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    toast('Not copied: ' + err.message);
  }
}

async function boardConnect(from, to) {
  if (!from || !to || from.id === to.id) return;
  try {
    await api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/edges', { method: 'POST', body: { from: from.id, to: to.id } });
    await boardRefresh();
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    toast(err.message === 'edge_exists' ? 'Those two are already linked' : 'Not linked: ' + err.message);
  }
}

async function boardRunNode(node) {
  if (!node || !state.board.id) return;
  try {
    const out = await api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/nodes/' + encodeURIComponent(node.id) + '/run', { method: 'POST' });
    if (out.node) {
      const current = state.board.board && state.board.board.nodes.find((entry) => entry.id === node.id);
      if (current) current.result = out.node.result;
    }
    paintInspector();
    toast(out.result && out.result.summary ? out.result.summary : 'Action ran');
    await boardRefresh();
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    toast('Could not run: ' + err.message);
  }
}

let boardPresenceBusy = false;
function boardSendPresence(payload) {
  if (!state.board.id || boardPresenceBusy) return;
  boardPresenceBusy = true;
  api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/presence', { method: 'POST', body: payload })
    .then((out) => {
      if (out && Array.isArray(out.people)) {
        state.board.people = out.people;
        if (window.BoardCanvas) BoardCanvas.setPresence(out.people, state.who.handle);
      }
    })
    .catch(() => { /* a dropped cursor frame is not worth a toast */ })
    .finally(() => { boardPresenceBusy = false; });
}

function boardSaveView(view) {
  if (!state.board.id) return;
  api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/view', { method: 'PATCH', body: view })
    .catch(() => { /* the next pan will try again */ });
}

/** The plan file goes into this person's own pane workspace; the agent reads it from there. */
async function boardHandoff(copyOnly) {
  if (!state.board.id) return;
  const note = $('board-handoff-note');
  try {
    const plan = await api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/handoff', { method: 'POST' });
    const text = plan.text || '';
    if (!copyOnly && plan.path) {
      const where = plan.agent_path || plan.path;
      panePrefill('Read ' + where + ' — that is the shared plan for this incident. Summarise it and list what you would check next. Do not change anything on a device.');
      if (note) note.textContent = 'Written to ' + plan.path + ' in your agent workspace.';
      toast('Plan ready — sent to your agent composer');
      setView('agent');
      return;
    }
    try { await navigator.clipboard.writeText(text); } catch (_) { /* clipboard may be blocked */ }
    if (note) {
      note.textContent = plan.path
        ? 'Also copied. Your agent can read ' + plan.path + '.'
        : 'Plan copied. Paste it into your agent, or ask a lead to turn on the agent pane.';
    }
    toast('Plan copied');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    if (note) note.textContent = 'Could not build the plan: ' + err.message;
  }
}

// ---------------------------------------------------------------------------
// Arcade: four canvas games in the page, one ladder per game on the hub
// ---------------------------------------------------------------------------

async function renderArcade() {
  if (typeof Arcade === 'undefined') return;
  Arcade.start($('view-arcade'), arcadeSubmit, api, toast);
  bindArcadeHall();
  if (!state.arcade) await loadArcade();
  paintArcade();
}

/** The arcade and the Hall of Fame are two rooms off the same payload; each jumps to the other. */
function bindArcadeHall() {
  for (const id of ['arcade-hall-link', 'arcade-hall-open']) {
    const button = $(id);
    if (!button || button.dataset.bound === '1') continue;
    button.dataset.bound = '1';
    button.addEventListener('click', () => setView('leaderboard'));
  }
}

async function loadArcade() {
  try {
    state.arcade = await api('/api/v1/arcade');
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    state.arcade = { games: [] };
  }
}

async function arcadeSubmit(game, score) {
  try {
    const res = await api('/api/v1/arcade/score', { method: 'POST', body: { game, score } });
    if (!res || !res.ok || !state.arcade) return;
    const row = state.arcade.games.find((entry) => entry.id === game);
    if (row) {
      row.my_best = res.best;
      row.my_plays = res.plays;
      row.leaderboard = res.leaderboard || row.leaderboard;
      row.top = row.leaderboard.length ? row.leaderboard[0].best : null;
    }
    paintArcade();
    toast(res.improved ? 'New best: ' + res.best : 'Round logged: ' + score);
  } catch (err) {
    if (err.message === 'unauthorized' || err.message === 'not_registered') return;
    toast('Score not saved: ' + err.message);
  }
}

function arcadeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '—';
}

function arcadeInitial(handle) {
  const clean = String(handle || '?').replace(/[^A-Za-z0-9]/g, '');
  return (clean.slice(0, 2) || '??').toUpperCase();
}

function paintArcade() {
  const data = state.arcade;
  if (!data) return;
  // The pane owns its tabs and header bests; the console draws the teaser that leads to the Hall.
  if (window.Arcade) Arcade.board(data);
  paintArcadeTeaser(data);
}

function paintArcadeTeaser(data) {
  const me = (state.who && state.who.handle) || '';
  const ladder = data.duel && Array.isArray(data.duel.ladder) ? data.duel.ladder : [];
  const title = $('arcade-hall-title');
  const copy = $('arcade-hall-text');
  if (title) {
    title.textContent = ladder.length
      ? ladder[0].handle + ' leads the Packet Duel ladder'
      : 'The board is empty';
  }
  if (copy) {
    copy.textContent = ladder.length
      ? 'Best runs, duel records and every recent finish live one room over.'
      : 'Play something and the first name goes up. The Hall has every ladder and every recent run.';
  }
  const box = $('arcade-hall-top');
  if (!box) return;
  clear(box);
  for (const [index, row] of ladder.slice(0, 3).entries()) {
    box.append(el('div', { class: 'arcade-hall-row' + (row.handle === me ? ' mine' : '') },
      el('span', { class: 'arcade-rank' + (index === 0 ? ' top' : ''), text: '#' + (index + 1) }),
      el('span', { class: 'arcade-avatar', text: arcadeInitial(row.handle) }),
      el('span', { class: 'arcade-who' },
        el('strong', { text: row.handle }),
        el('span', { class: 'muted small', text: row.wins + '-' + row.losses + '-' + row.draws + ' · best streak ' + row.best_streak })),
      el('span', { class: 'arcade-score', text: row.wins + 'W' })));
  }
}

// ---------------------------------------------------------------------------
// Hall of Fame: the arcade's scoreboard as its own room
// ---------------------------------------------------------------------------

function hallGame(id) {
  const data = state.arcade || {};
  if (id === 'duel') {
    const duel = data.duel || {};
    return {
      id: 'duel', name: 'Packet Duel', kind: 'duel', unit: 'wins',
      rows: Array.isArray(duel.ladder) ? duel.ladder : [],
      mine: duel.mine || null,
      matches: Number(duel.matches) || 0,
      players: Number(duel.players) || (Array.isArray(duel.ladder) ? duel.ladder.length : 0),
    };
  }
  const game = (Array.isArray(data.games) ? data.games : []).find((entry) => entry.id === id) || {};
  return {
    id, name: game.name || id, kind: 'solo', unit: game.unit || 'points',
    rows: Array.isArray(game.leaderboard) ? game.leaderboard : [],
    mine: { best: game.my_best === undefined ? null : game.my_best, plays: Number(game.my_plays) || 0 },
    players: Number(game.players) || 0,
    runs: Number(game.runs) || 0,
  };
}

async function renderLeaderboard() {
  bindHallTabs();
  // A duel just finished elsewhere may have moved the ladder: read it fresh on every visit.
  await loadArcade();
  paintHall();
}

function bindHallTabs() {
  for (const tab of document.querySelectorAll('[data-hall-game]')) {
    if (tab.dataset.bound === '1') continue;
    tab.dataset.bound = '1';
    tab.addEventListener('click', () => {
      state.hall = tab.dataset.hallGame;
      paintHall();
    });
  }
}

function paintHall() {
  const data = state.arcade;
  if (!data) return;
  const stats = data.stats || {};
  const statsBox = $('hall-stats');
  if (statsBox) {
    clear(statsBox);
    for (const [label, value] of [
      ['Players', stats.players], ['Runs', stats.runs], ['Duels', stats.duels], ['Games', (data.games || []).length],
    ]) {
      statsBox.append(el('div', { class: 'hall-stat' },
        el('b', { text: arcadeNumber(Number(value) || 0) }), el('span', { text: label })));
    }
  }
  paintHallYou(data);
  paintHallRecent(data);

  const game = hallGame(state.hall);
  for (const tab of document.querySelectorAll('[data-hall-game]')) {
    tab.setAttribute('aria-selected', tab.dataset.hallGame === game.id ? 'true' : 'false');
  }
  const me = (state.who && state.who.handle) || '';
  const title = $('hall-board-title');
  const note = $('hall-board-note');
  if (title) title.textContent = game.kind === 'duel' ? 'Packet Duel · ladder' : game.name + ' · best runs';
  if (note) {
    note.textContent = game.kind === 'duel'
      ? game.players + ' players · ' + game.matches + ' matches'
      : game.players + ' players · ' + game.runs + ' runs';
  }

  const podium = $('hall-podium');
  const board = $('hall-board');
  const empty = $('hall-empty');
  if (!podium || !board) return;
  clear(podium);
  clear(board);
  if (!game.rows.length) {
    show(podium, false);
    show(board, false);
    show(empty, true);
    return;
  }
  show(empty, false);
  show(podium, true);
  for (const [index, row] of game.rows.slice(0, 3).entries()) {
    podium.append(el('div', { class: 'hall-step rank-' + (index + 1) + (row.handle === me ? ' mine' : '') },
      el('span', { class: 'hall-step-rank', text: '#' + (index + 1) }),
      el('span', { class: 'hall-step-avatar', text: arcadeInitial(row.handle) }),
      el('strong', { class: 'hall-step-name', text: row.handle }),
      el('b', { class: 'hall-step-value', text: game.kind === 'duel' ? row.wins + ' wins' : arcadeNumber(row.best) }),
      el('span', { class: 'hall-step-meta', text: game.kind === 'duel'
        ? row.wins + '–' + row.losses + '–' + row.draws + ' · streak ' + row.best_streak
        : row.plays + (row.plays === 1 ? ' run' : ' runs') })));
  }

  const rest = game.rows.slice(3);
  const mineInRows = game.rows.some((row) => row.handle === me);
  if (rest.length) {
    show(board, true);
    board.append(hallTable(rest, me, game.kind, 4));
  } else {
    show(board, false);
  }
  if (!mineInRows && me) {
    const mine = game.mine;
    const played = game.kind === 'duel'
      ? mine && (mine.wins + mine.losses + mine.draws) > 0
      : mine && mine.best !== null && mine.best !== undefined;
    if (played) {
      board.append(el('p', { class: 'hall-mine' },
        el('span', { text: 'Your line: ' }),
        game.kind === 'duel'
          ? mine.wins + 'W · ' + mine.losses + 'L · ' + mine.draws + 'D · best streak ' + mine.best_streak
          : 'best ' + arcadeNumber(mine.best) + ' ' + game.unit + ' · ' + mine.plays + ' runs',
        el('span', { class: 'muted small', text: ' — outside the top rows here.' })));
      show(board, true);
    }
  }
}

function hallTable(rows, me, kind, startRank) {
  const table = el('table', { class: 'hall-table' });
  const head = el('tr');
  const columns = kind === 'duel'
    ? ['#', 'Player', 'Wins', 'W–L–D', 'Streak', 'Last match']
    : ['#', 'Player', 'Best', 'Runs', 'Last run'];
  for (const column of columns) head.append(el('th', null, column));
  table.append(el('thead', null, head));
  const body = el('tbody');
  rows.forEach((row, index) => {
    const tr = el('tr', { class: row.handle === me ? 'mine' : null });
    tr.append(el('td', { class: 'hall-table-rank', text: '#' + (startRank + index) }));
    tr.append(el('td', null, el('span', { class: 'hall-table-who' },
      el('span', { class: 'arcade-avatar', text: arcadeInitial(row.handle) }),
      el('strong', { text: row.handle }))));
    if (kind === 'duel') {
      tr.append(el('td', { class: 'num', text: String(row.wins) }));
      tr.append(el('td', { class: 'mono', text: row.wins + '–' + row.losses + '–' + row.draws }));
      tr.append(el('td', { class: 'mono', text: row.streak + ' / ' + row.best_streak }));
    } else {
      tr.append(el('td', { class: 'num', text: arcadeNumber(row.best) }));
      tr.append(el('td', { class: 'mono', text: String(row.plays) }));
    }
    tr.append(el('td', { class: 'muted small', text: row.last ? timeAgo(row.last) + ' ago' : '—' }));
    body.append(tr);
  });
  table.append(body);
  return table;
}

function paintHallYou(data) {
  const box = $('hall-you');
  if (!box) return;
  clear(box);
  box.append(el('h3', null, 'Your line'));
  const rows = (data.games || []).filter((game) => game.id !== 'duel').map((game) => [game.name,
    game.my_best === null || game.my_best === undefined ? '—' : arcadeNumber(game.my_best),
    game.my_plays ? game.my_plays + ' runs' : 'not played']);
  const duel = data.duel && data.duel.mine ? data.duel.mine : null;
  rows.push(['Packet Duel',
    duel && duel.wins + duel.losses + duel.draws > 0 ? duel.wins + 'W · ' + duel.losses + 'L' : '—',
    duel && duel.best_streak ? 'best streak ' + duel.best_streak : 'not played']);
  for (const [name, value, meta] of rows) {
    box.append(el('div', { class: 'hall-you-row' },
      el('span', { class: 'hall-you-name', text: name }),
      el('b', { text: value }),
      el('span', { class: 'muted small', text: meta })));
  }
}

function paintHallRecent(data) {
  const list = $('hall-recent');
  if (!list) return;
  clear(list);
  const recent = Array.isArray(data.recent) ? data.recent : [];
  const names = new Map((data.games || []).map((game) => [game.id, game.name]));
  for (const run of recent) {
    list.append(el('li', { class: 'hall-recent-row' },
      el('span', { class: 'arcade-avatar', text: arcadeInitial(run.handle) }),
      el('span', { class: 'hall-recent-who' }, el('strong', { text: run.handle }),
        el('span', { class: 'muted small', text: names.get(run.game) || run.game })),
      el('b', { class: 'hall-recent-score', text: arcadeNumber(run.score) }),
      el('span', { class: 'hall-recent-when', text: timeAgo(run.at) })));
  }
  show($('hall-recent-empty'), recent.length === 0);
}

// ---------------------------------------------------------------------------
// Token mode (an install without Google sign-in)
// ---------------------------------------------------------------------------

function startToken(value) {
  state.mode = 'token';
  state.token = value;
  try { sessionStorage.setItem(TOKEN_KEY, value); } catch (_) { /* private mode: this tab only anyway */ }
  show($('signin-error'), false);
  show($('signin'), false);
  return api('/api/v1/session').then((payload) => {
    state.who = {
      oauth: false,
      registered: true,
      role: payload.role,
      handle: payload.handle,
      name: payload.name,
      email: payload.email || '',
      service: payload.service,
      service_ok: payload.service_ok,
      sonar_base_url: payload.sonar_base_url || '',
    };
    showApp();
    setView('overview');
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => { if (state.token) refreshCurrent(); }, REFRESH_MS);
  }).catch(() => { /* api() already signed us out or redirected */ });
}

function signInWithToken() {
  const value = $('token').value.trim();
  if (!value) {
    $('signin-error').textContent = 'Paste your token first.';
    show($('signin-error'), true);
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
    state.mode = 'session';
    show($('signin'), true);
    show($('signin-google'), true);
    show($('signin-token'), false);
    $('signin-error').textContent = SIGNIN_ERRORS[failure] || SIGNIN_ERRORS.start;
    show($('signin-error'), true);
    history.replaceState(null, '', location.pathname);
    return;
  }

  const session = await probeSession();

  if (session && session.oauth) {
    state.mode = 'session';
    state.who = session;
    if (state.who.registered) renderSession();
    else guestView();
    return;
  }

  // No sign-in configured: the token box is the way in, exactly as before.
  state.mode = 'token';
  let saved = '';
  try { saved = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (_) { saved = ''; }
  if (saved) { startToken(saved); return; }
  signOut('');
}

document.addEventListener('DOMContentLoaded', () => {
  show($('signin-token'), false);
  $('signin-button').addEventListener('click', signInWithToken);
  $('token').addEventListener('keydown', (event) => { if (event.key === 'Enter') signInWithToken(); });
  $('board-new').addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = $('board-title').value.trim();
    if (!title) return;
    try {
      const scope = $('board-scope') && $('board-scope').value === 'restricted' ? 'restricted' : 'community';
      const audience = scope === 'restricted' ? boardSelectedRoles($('board-roles')) : [];
      const made = await api('/api/v1/boards', { method: 'POST', body: { title, site: $('board-site').value.trim(), scope, audience } });
      $('board-title').value = '';
      $('board-site').value = '';
      if ($('board-scope')) $('board-scope').value = 'community';
      show($('board-roles'), false);
      state.board.list.unshift(made.board);
      await boardSelect(made.board.id);
      toast('Board created');
    } catch (err) {
      if (err.message === 'unauthorized' || err.message === 'not_registered') return;
      toast('Board not created: ' + err.message);
    }
  });
  $('board-vis-edit').addEventListener('click', () => {
    const board = state.board.board;
    if (!board) return;
    $('board-vis-scope').value = board.scope === 'restricted' ? 'restricted' : 'community';
    boardRoleChecks($('board-vis-roles'), board.audience);
    show($('board-vis-roles'), board.scope === 'restricted');
    show($('board-vis-panel'), true);
  });
  $('board-vis-cancel').addEventListener('click', () => show($('board-vis-panel'), false));
  $('board-vis-scope').addEventListener('change', () => show($('board-vis-roles'), $('board-vis-scope').value === 'restricted'));
  $('board-vis-save').addEventListener('click', async () => {
    if (!state.board.id) return;
    const scope = $('board-vis-scope').value === 'restricted' ? 'restricted' : 'community';
    const audience = scope === 'restricted' ? boardSelectedRoles($('board-vis-roles')) : [];
    try {
      await api('/api/v1/boards/' + encodeURIComponent(state.board.id) + '/visibility', { method: 'PATCH', body: { scope, audience } });
      show($('board-vis-panel'), false);
      toast('Visibility updated');
      await renderBoard();
    } catch (err) {
      if (err.message === 'unauthorized' || err.message === 'not_registered') return;
      toast('Not changed: ' + err.message);
    }
  });
  $('pane-compose').addEventListener('submit', (event) => { event.preventDefault(); panePrompt(); });
  $('board-handoff').addEventListener('click', () => boardHandoff(false));
  $('board-copy').addEventListener('click', () => boardHandoff(true));
  $('refresh').addEventListener('click', refreshCurrent);
  $('signout').addEventListener('click', () => {
    if (state.mode === 'session') {
      stopStream();
      fetch('/auth/logout', { method: 'POST', headers: { 'X-NOC-Session': '1' }, credentials: 'same-origin' })
        .catch(() => {})
        .then(() => { location.assign('/auth/login?next=%2Fui%2F'); });
      return;
    }
    signOut('');
  });
  $('guest-signout').addEventListener('click', () => {
    stopStream();
    fetch('/auth/logout', { method: 'POST', headers: { 'X-NOC-Session': '1' }, credentials: 'same-origin' })
      .catch(() => {})
      .then(() => { location.assign('/auth/login?next=%2Fui%2F'); });
  });
  $('claim-button').addEventListener('click', claim);
  $('claim-ticket').addEventListener('keydown', (event) => { if (event.key === 'Enter') claim(); });
  $('handoff-button').addEventListener('click', handoff);
  $('token-button').addEventListener('click', issueToken);
  $('sonar-save').addEventListener('click', connectSonar);
  $('sonar-token').addEventListener('keydown', (event) => { if (event.key === 'Enter') connectSonar(); });
  $('sonar-disconnect').addEventListener('click', disconnectSonar);
  $('mymate-save').addEventListener('click', connectMyMate);
  $('mymate-password').addEventListener('keydown', (event) => { if (event.key === 'Enter') connectMyMate(); });
  $('mymate-disconnect').addEventListener('click', disconnectMyMate);
  $('google-connect').addEventListener('click', connectGoogle);
  $('google-disconnect').addEventListener('click', disconnectGoogle);
  $('admin-sonar-button').addEventListener('click', adminRenewSonar);
  $('admin-mymate-button').addEventListener('click', adminSetMyMate);
  $('admin-google-button').addEventListener('click', adminReplaceGoogle);
  $('admin-restart-button').addEventListener('click', adminRestart);
  $('member-add').addEventListener('click', addMember);
  $('member-name').addEventListener('keydown', (event) => { if (event.key === 'Enter') addMember(); });
  $('token-handle').addEventListener('keydown', (event) => { if (event.key === 'Enter') issueToken(); });

  for (const button of document.querySelectorAll('[data-goto]')) {
    button.addEventListener('click', () => setView(button.dataset.goto));
  }
  $('inbox-q').addEventListener('input', (event) => {
    state.inboxQuery = event.target.value;
    renderInboxList();
  });
  for (const chip of document.querySelectorAll('[data-inbox-filter]')) {
    chip.addEventListener('click', () => {
      state.inboxFilter = chip.dataset.inboxFilter;
      for (const other of document.querySelectorAll('[data-inbox-filter]')) other.classList.toggle('on', other === chip);
      renderInbox();
    });
  }
  $('activity-q').addEventListener('input', (event) => {
    state.activityQuery = event.target.value;
    renderActivityList();
  });
  for (const chip of document.querySelectorAll('[data-source]')) {
    chip.addEventListener('click', () => {
      state.activitySource = chip.dataset.source;
      for (const other of document.querySelectorAll('[data-source]')) other.classList.toggle('on', other === chip);
      renderActivityList();
    });
  }
  $('security-q').addEventListener('input', (event) => {
    state.securityQuery = event.target.value;
    renderSecurityList();
  });

  $('pane-open').addEventListener('click', () => {
    const session = paneActive();
    if (!session) return;
    session.ended = false;
    session.status = 'idle';
    session.cover = null;
    paneRenderCover();
    paneConnect(session.id);
  });
  $('pane-end').addEventListener('click', () => paneEnd());
  $('pane-copy').addEventListener('click', paneCopySelection);
  $('pane-paste').addEventListener('click', panePaste);
  $('pane-link').addEventListener('click', paneCopyLink);

  let sitesTimer = null;
  $('sites-q').addEventListener('input', (event) => {
    state.sitesQuery = event.target.value;
    if (sitesTimer) clearTimeout(sitesTimer);
    sitesTimer = setTimeout(renderSites, 250);
  });

  boot();
});

async function adminRenewSonar() {
  const input = $('admin-sonar');
  const token = input.value.trim();
  show($('admin-sonar-error'), false);
  if (!token) { $('admin-sonar-error').textContent = 'Paste the new Sonar token.'; show($('admin-sonar-error'), true); return; }
  try {
    await api('/api/v1/admin/sonar', { method: 'POST', body: { token } });
    input.value = '';
    toast('Team Sonar token renewed; restart the service to pick it up.');
    renderAdmin();
  } catch (err) {
    $('admin-sonar-error').textContent = (err.payload && err.payload.detail) || 'Could not renew: ' + err.message;
    show($('admin-sonar-error'), true);
  }
}
async function adminSetMyMate() {
  const user = $('admin-mymate-user').value.trim();
  const password = $('admin-mymate-pass').value;
  show($('admin-mymate-error'), false);
  try {
    await api('/api/v1/admin/mymate', { method: 'POST', body: { user, password } });
    $('admin-mymate-user').value = '';
    $('admin-mymate-pass').value = '';
    toast('Team MyMate account set; restart the service to pick it up.');
    renderAdmin();
  } catch (err) {
    $('admin-mymate-error').textContent = (err.payload && err.payload.detail) || 'Could not set: ' + err.message;
    show($('admin-mymate-error'), true);
  }
}
async function adminReplaceGoogle() {
  const input = $('admin-google');
  const refresh = input.value.trim();
  show($('admin-google-error'), false);
  try {
    await api('/api/v1/admin/google', { method: 'POST', body: { refresh_token: refresh } });
    input.value = '';
    toast('Team Google refresh token replaced. Panes already open keep their per-session copy until reopened.');
    renderAdmin();
  } catch (err) {
    $('admin-google-error').textContent = (err.payload && err.payload.detail) || 'Could not replace: ' + err.message;
    show($('admin-google-error'), true);
  }
}
async function adminRestart() {
  show($('admin-restart-error'), false);
  try {
    await api('/api/v1/admin/restart', { method: 'POST' });
    toast('Restarting the service…');
  } catch (err) {
    $('admin-restart-error').textContent = (err.payload && err.payload.detail) || 'Could not restart: ' + err.message;
    show($('admin-restart-error'), true);
  }
}
