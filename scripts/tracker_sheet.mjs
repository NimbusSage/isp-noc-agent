#!/usr/bin/env node
// Tracker Sheet helper — NOC Ticket Tracker 2.1 append-only writer.
//
// Companion to the `tracker-sheet` skill. Reads the live tracker tab plus its
// Pick List dropdowns and writes ONE validated row per invocation into the first
// empty row top-down (never overwrites a tech's active input).
//
// Two intents today, both still send via Send Count so N8N picks them up:
//   - Ticket path: create_ticket true/omitted → Create Ticket=TRUE, Send Count=1
//     → the sheet automation creates the real Sonar ticket from the row.
//   - Alert-only path (no ticket): create_ticket false → Create Ticket=FALSE,
//     Send Count=1 → N8N can still send the Google Chat alert, but the sheet
//     automation must NOT create a ticket because Create Ticket is FALSE.
//
// The Create Ticket column (Q, col 16) is what the sheet automation reads to
// decide ticket vs alert-only. The helper default is TRUE, so existing
// "create a ticket" behavior is unchanged; create_ticket:false is the
// alert-only path (typical: grid outages, planned/prearranged power events).
//
// Sending runs through Send Count (N8N watches it), so every write path is
// gated and audited.
//
// Auth: user-OAuth only (tracker sheet lives outside the company domain).
// Reuses scripts/google_user_auth.mjs — same pattern as temp_ospf_sheet.mjs.
// Secrets live outside the repo (owner-only file), never in chat/git.
//
// Commands (read-only unless noted):
//   inspect                          sheet metadata + header signature + dropdowns + row count
//   plan-append --data '<json>'      validate + dup-guard + print planned row (NO write)
//   append --data '<json>' --confirm-write true     gated single-row append + readback + audit
//   resend --row <n> --data '<json>' --confirm-write true
//                                    rewrite an EXISTING row in place and bump its
//                                    Send Count so N8N sends it again (deleted/wrong
//                                    ticket, corrected row). Extra guards: the row's
//                                    own Ticket #, and open Sonar tickets whose subject
//                                    carries this row's tower + issue.
//   set-notes --row <n> --notes '<text>' --confirm-write true       gated Notes-cell update on a sent row
//   export-training [--out file]     labeled JSONL of real rows (future local classifier)
//
// Two intents today, both still send via Send Count so N8N picks them up:
//   - Ticket path: data.create_ticket true/omitted → Create Ticket=TRUE,
//     Send Count=1 → sheet automation creates the real Sonar ticket.
//   - Alert-only path (no ticket): data.create_ticket false → Create Ticket=FALSE,
//     Send Count=1 → N8N can still send Google Chat alert; sheet automation must
//     NOT create a ticket because Create Ticket is FALSE.
//
// Gates for append (ALL required):
//   TRACKER_ACCESS=write, TRACKER_WRITE_ENABLED=true, CLI --confirm-write true
//
// Live schema (verified against the org's tracker spreadsheet):
//   Tracker tab 'NOC Ticket Tracker' (default name; TRACKER_TAB overrides), header row 1, 46+ cols A:AT+.
//   Col D (idx 3) is 'Distance (miles)' — 'n/a' for single-site, auto-filled
//   miles for link tickets. Agent fills A:S (0-19); T:AT auto-fill (coords,
//   contacts, ticket name). Ticket # (F) filled by automation.
//   Status: 'Pick List'!J11:J21 (10 values, J18 blank). Issue: A2:A44 (43).
//   Priority: L11:L14. Tower1/2: Pick List I2:I. Booleans: G,K,M,N,Q,S.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvPrefixes } from './env_load.mjs';
import {
  GOOGLE_SHEETS,
  GOOGLE_SHEETS_READONLY,
  getGoogleUserToken,
} from './google_user_auth.mjs';

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function auditFile() {
  return process.env.TRACKER_AUDIT_FILE
    ? resolve(process.env.TRACKER_AUDIT_FILE)
    : resolve(ROOT, 'logs/tracker_sheet_audit.jsonl');
}

// Header signature: anchor columns the helper depends on (index -> exact text).
const HEADER_SIGNATURE = {
  0: 'Status',
  1: 'Tower 1 (AP)',
  2: 'Tower 2 (ST)',
  3: 'Distance (miles)',
  4: 'Town Name, and problem device',
  5: 'Ticket #',
  6: 'Issue',
  15: 'Tech Who Reached Out to TH',
  16: 'Notes',
  17: 'Create Ticket',
  18: 'Priority',
  19: 'Send to Auto Tracker',
};

const RESOLVED_STATUS = 'Resolved';

// Human-facing name this install's agent goes by: col P (Tech Who Reached Out to
// TH) by default. AGENT_NAME in .env; the product default otherwise. It is this
// install's own name, so a hub's "NOC Agent" and a tech's agent never look like the
// same author; same hygiene as scripts/agent_identity.py (no control characters, no
// angle brackets, 60 max) because the value lands in a sheet cell and a Chat card.
export function agentName(env = process.env) {
  const raw = String(env.AGENT_NAME || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return raw.slice(0, 60).trim() || 'NOC Agent';
}
// A duplicate = same towers + issue with a non-resolved status (still live).
function isLiveRow(status) {
  return String(status || '').trim() !== '' && String(status).trim() !== RESOLVED_STATUS;
}

export function loadConfig(env = process.env) {
  const spreadsheetId = env.TRACKER_SPREADSHEET_ID;
  if (!spreadsheetId) throw new Error('Missing TRACKER_SPREADSHEET_ID; set the tracker spreadsheet id (from its URL) in .env');
  const tab = env.TRACKER_TAB || 'NOC Ticket Tracker';
  const pickTab = env.TRACKER_PICK_TAB || 'Pick List';
  const authMode = env.TRACKER_AUTH_MODE || 'user-oauth';
  if (authMode !== 'user-oauth') throw new Error('TRACKER_AUTH_MODE must be user-oauth (external-domain sheet)');
  const oauthFile = env.TRACKER_OAUTH_FILE;
  if (!oauthFile) throw new Error('Missing TRACKER_OAUTH_FILE; configure the user-OAuth secret path in .env');
  return {
    spreadsheetId,
    tab,
    pickTab,
    authMode,
    oauthFile: resolve(oauthFile),
    access: env.TRACKER_ACCESS || 'readonly',
    writeEnabled: env.TRACKER_WRITE_ENABLED === 'true',
    headerRow: Number(env.TRACKER_HEADER_ROW || 1),
  };
}

async function tokenFor(cfg, scope, fetchImpl = fetch) {
  return getGoogleUserToken(cfg.oauthFile, scope, fetchImpl);
}

export async function apiGet(cfg, path, scope, fetchImpl = fetch) {
  const token = await tokenFor(cfg, scope, fetchImpl);
  const res = await fetchImpl(`${SHEETS_API}/${cfg.spreadsheetId}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Sheets API GET ${path} failed (HTTP ${res.status})`);
  return res.json();
}

export async function readValues(cfg, range, fetchImpl = fetch) {
  const body = await apiGet(cfg, `/values/${encodeURIComponent(range)}`, GOOGLE_SHEETS_READONLY, fetchImpl);
  if (body.error) throw new Error(`Sheets values error for ${range}: ${JSON.stringify(body.error).slice(0, 200)}`);
  return body.values || [];
}

export async function fetchDropdowns(cfg, fetchImpl = fetch) {
  const [statusRaw, issueRaw, priRaw, towersRaw] = await Promise.all([
    readValues(cfg, `'${cfg.pickTab}'!J11:J21`, fetchImpl),
    readValues(cfg, `'${cfg.pickTab}'!A2:A44`, fetchImpl),
    readValues(cfg, `'${cfg.pickTab}'!L11:L14`, fetchImpl),
    readValues(cfg, `'${cfg.pickTab}'!I2:I4000`, fetchImpl),
  ]);
  const statuses = statusRaw.map((r) => r[0] ?? '').filter((v) => String(v).trim() !== '');
  const issues = issueRaw.map((r) => r[0] ?? '').filter((v) => String(v).trim() !== '');
  const priorities = priRaw.map((r) => r[0] ?? '').filter((v) => String(v).trim() !== '');
  const towers = new Set(towersRaw.map((r) => String(r[0] ?? '').trim()).filter(Boolean));
  return { statuses, issues, priorities, towers };
}

export function checkHeaderSignature(headerRow) {
  const mismatches = [];
  for (const [idx, expected] of Object.entries(HEADER_SIGNATURE)) {
    const actual = headerRow[Number(idx)] ?? '';
    if (actual !== expected) mismatches.push({ col: Number(idx), expected, actual });
  }
  return mismatches;
}

export function validateTicket(data, dropdowns) {
  const errors = [];
  const req = (v, name) => {
    if (!String(v ?? '').trim()) errors.push(`${name} is required`);
  };
  req(data.status, 'status');
  req(data.tower1, 'tower1');
  req(data.issue, 'issue');
  req(data.notes, 'notes');
  if (data.status && !dropdowns.statuses.includes(data.status)) {
    errors.push(`status ${JSON.stringify(data.status)} not in Pick List J11:J21`);
  }
  if (data.issue && !dropdowns.issues.includes(data.issue)) {
    errors.push(`issue ${JSON.stringify(data.issue)} not in Pick List A2:A44`);
  }
  const priority = data.priority || 'LOW';
  if (!dropdowns.priorities.includes(priority)) {
    errors.push(`priority ${JSON.stringify(priority)} not in Pick List L11:L14`);
  }
  if (data.tower1 && !dropdowns.towers.has(String(data.tower1).trim())) {
    errors.push(`tower1 ${JSON.stringify(data.tower1)} not in tower list`);
  }
  if (data.tower2 && String(data.tower2).trim() && !dropdowns.towers.has(String(data.tower2).trim())) {
    errors.push(`tower2 ${JSON.stringify(data.tower2)} not in tower list`);
  }
  if (data.status === RESOLVED_STATUS || data.status === 'Dispatched') {
    errors.push(`status ${JSON.stringify(data.status)} is a lifecycle state; new tickets must not use it`);
  }
  // Ticket # (F) is normally owned by the sheet automation on the ticket path.
  // An explicit Ticket # is only allowed on alert-only rows — the natural
  // high-confidence-duplicate workflow references the EXISTING ticket the
  // duplicate belongs to (create_ticket:false + ticket). On the ticket path
  // a hand-written Ticket # would fight the automation.
  if (data.ticket && String(data.ticket).trim() && data.create_ticket !== false) {
    errors.push(`ticket (Ticket #) may only be set on alert-only rows (create_ticket:false); the automation owns F on the ticket path`);
  }
  return { errors, priority, tech: String(data.tech || agentName()).trim() || agentName() };
}

const bool = (v) => (String(v ?? '').toUpperCase() === 'TRUE' ? 'TRUE' : 'FALSE');

// Build the 21-cell A:U row. Ticket # (F) stays blank for the automation on
// the ticket path; alert-only duplicate rows (create_ticket:false) may carry
// data.ticket so the row points at the EXISTING ticket it belongs to.
// Distance (D, idx 3) is a sheet ARRAYFORMULA (auto-calculates miles between
// the two sites, 'n/a' for single-site) — the helper NEVER writes it: idx 3
// is always '' here and the writer skips column D entirely. Writing any value
// into D breaks the spill and takes down D1 with #REF! (seen live).
//
// Two intents today, both still send via Send Count so N8N picks them up:
//
//  - Ticket path: create_ticket true/omitted + Create Ticket=TRUE + Send Count=1
//    → the sheet automation creates the real Sonar ticket from the row.
//  - Alert-only path (no ticket): create_ticket false + Create Ticket=FALSE +
//    Send Count=1 → N8N can still send the Google Chat alert, but the sheet
//    automation must NOT create a ticket because Create Ticket is FALSE.
//
// create_ticket is the agent-facing intent flag; Create Ticket is the sheet
// column the automation reads. Helper default (omitted create_ticket) is true
// so existing "create a ticket" behavior is unchanged.
//
// S (Send to Auto Tracker checkbox) stays FALSE — the API path sends via
// T (Send Count) instead: N8N watches T for changes, so a new ticket writes
// T=1. Resends/modifies increment the existing T value (never the checkbox).
// sendCount (optional) is the resend path: N8N watches Send Count for a CHANGE,
// so rewriting a row must bump the number the row already carries, never reset
// it to 1 (that would look unchanged to some N8N versions and duplicate-send).
// Spreadsheet formula injection guard: ticket-derived free text (issue, notes, town/device)
// written with USER_ENTERED becomes a live formula when a cell starts with = + - @ (tab/CR
// variants too). Prefix such a value with a single quote so Sheets stores it as text. Applied
// only to the payload at the write sites; buildRow/readback keep the logical (unguarded) value,
// and readback accepts either form because Sheets may return the stored text with the quote.
export function guardFormulaCell(value) {
  const s = String(value ?? '');
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : value;
}
export function guardFormulaRow(row) { return row.map(guardFormulaCell); }
function cellMatches(written, logical) {
  const w = String(written ?? '');
  return w === String(logical ?? '') || w === String(guardFormulaCell(logical ?? ''));
}

export function buildRow(data, priority, tech, { sendCount } = {}) {
  const send = data.send === undefined ? true : String(data.send).toUpperCase() === 'TRUE';
  const createTicket = data.create_ticket === false
    ? 'FALSE'
    : 'TRUE';
  return [
    data.status, // A Status
    data.tower1, // B Tower 1 (AP)
    data.tower2 || '', // C Tower 2 (ST)
    '', // D Distance (miles) — FORMULA column, never written (see above)
    data.town_device || '', // E Town Name, and problem device
    createTicket === 'TRUE' ? '' : String(data.ticket || ''), // F Ticket # (automation fills on ticket path; alert-only dup may reference existing)
    data.issue, // G Issue
    bool(data.is_cx_ap), // H is cx AP
    data.ap_ip || '', // I AP IP
    data.tracking_ip || '', // J Tracking IP
    data.towers_affected || '', // K Towers Affected
    bool(data.called), // L Called TH
    data.last_called || '', // M Last Time Called (h:MM AM/PM)
    bool(data.texted), // N Texted TH
    bool(data.oncall_dispatched), // O On-Call Dispatched
    tech, // P Tech Who Reached Out to TH
    data.notes, // Q Notes
    createTicket, // R Create Ticket — TRUE=ticket request, FALSE=alert only (no ticket)
    priority, // S Priority
    'FALSE', // T Send to Auto Tracker (human path; API sends via U)
    sendCount !== undefined ? String(sendCount) : (send ? '1' : ''), // U Send Count (N8N trigger; resends increment it)
  ];
}

// A row is open when every human-filled cell is blank. Checkbox/boolean
// columns (G,K,M,N,Q,S) come pre-filled FALSE and T:AT holds template
// formulas, so they are ignored — only content cells count. Rows fill
// top-down like a tech.
const CONTENT_CELLS = [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 15, 16, 18, 20];
export function isRowEmpty(row) {
  return CONTENT_CELLS.every((i) => String(row[i] ?? '').trim() === '');
}

export function firstEmptyRow(rows, { startRow = 2 } = {}) {
  for (let i = 0; i < rows.length; i++) {
    if (isRowEmpty(rows[i])) return startRow + i;
  }
  return -1;
}

// ignoreRow: the row being resent is by definition a duplicate of itself.
export async function findDuplicate(cfg, data, fetchImpl = fetch, { ignoreRow = 0 } = {}) {
  const rows = await readValues(cfg, `'${cfg.tab}'!A2:R1000`, fetchImpl);
  const t1 = String(data.tower1 || '').trim().toLowerCase();
  const t2 = String(data.tower2 || '').trim().toLowerCase();
  const iss = String(data.issue || '').trim().toLowerCase();
  for (let i = 0; i < rows.length; i++) {
    if (ignoreRow && i + 2 === ignoreRow) continue;
    const r = rows[i];
    const rs = String(r[0] ?? '').trim();
    if (!isLiveRow(rs)) continue;
    if (
      String(r[1] ?? '').trim().toLowerCase() === t1 &&
      String(r[2] ?? '').trim().toLowerCase() === t2 &&
      String(r[6] ?? '').trim().toLowerCase() === iss
    ) {
      return { row: i + 2, status: rs, ticket: String(r[5] ?? '').trim() };
    }
  }
  return null;
}

export async function planAppend(cfg, data, fetchImpl = fetch) {
  const headerRows = await readValues(cfg, `'${cfg.tab}'!A1:AT1`, fetchImpl);
  const mismatches = checkHeaderSignature(headerRows[0] || []);
  if (mismatches.length) {
    throw new Error(`Header signature drift — refusing to write: ${JSON.stringify(mismatches)}`);
  }
  const dropdowns = await fetchDropdowns(cfg, fetchImpl);
  const { errors, priority, tech } = validateTicket(data, dropdowns);
  if (errors.length) throw new Error(`Ticket validation failed: ${errors.join('; ')}`);
  // Duplicate guard — natural high-confidence-duplicate workflow (operator rule):
  // same towers + same issue against a live row is a high-confidence
  // duplicate; a SECOND ticket must never be created for it. The
  // ticket path (create_ticket true/omitted) refuses. The alert-only path
  // (create_ticket:false + explicit ticket referencing the EXISTING ticket)
  // is allowed so the company alert still fires with the row pointing at the
  // existing ticket. Slightly different issues/towers are never caught here —
  // only exact tower1+tower2+issue matches count as duplicates.
  const duplicate = await findDuplicate(cfg, data, fetchImpl);
  if (duplicate && data.create_ticket !== false) {
    throw new Error(
      `Duplicate live row ${duplicate.row} (status ${duplicate.status}, ticket ${duplicate.ticket || 'none yet'}) — refusing second ticket. High-confidence duplicate: reuse the existing ticket ${duplicate.ticket || '(see row)'}, append new info to it, and file the alert as an alert-only row (create_ticket:false + ticket:${duplicate.ticket || '<existing #>'})`,
    );
  }
  const grid = await readValues(cfg, `'${cfg.tab}'!A2:U1000`, fetchImpl);
  const targetRow = firstEmptyRow(grid);
  if (targetRow < 0) throw new Error('No empty row in A2:U1000 — sheet is full, escalate to a human');
  return { row: buildRow(data, priority, tech), priority, tech, targetRow, duplicate };
}

function audit(entry) {
  const file = auditFile();
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

export async function appendTicket(cfg, data, { confirmWrite = false } = {}, fetchImpl = fetch) {
  if (cfg.access !== 'write') throw new Error('TRACKER_ACCESS is not write; escalate to Editor grant + ACCESS=write first');
  if (!cfg.writeEnabled) throw new Error('TRACKER_WRITE_ENABLED is not true; write kill switch is off');
  if (!confirmWrite) throw new Error('Append requires --confirm-write true (deliberate CLI gate)');
  // Prewrite re-read: dup guard + target row still empty (a tech may have
  // taken it since planning — never overwrite someone's active input).
  const planned = await planAppend(cfg, data, fetchImpl);
  const fresh = await readValues(cfg, `'${cfg.tab}'!A${planned.targetRow}:U${planned.targetRow}`, fetchImpl);
  if (!isRowEmpty(fresh[0] || [])) {
    throw new Error(`Target row ${planned.targetRow} is no longer empty — someone is inputting there; re-run plan-append for a fresh row`);
  }
  // Column D holds a sheet ARRAYFORMULA and must never be written, so the
  // row goes out as TWO ranges (A:C + E:U) in one atomic batchUpdate.
  const token = await tokenFor(cfg, GOOGLE_SHEETS, fetchImpl);
  const res = await fetchImpl(
    `${SHEETS_API}/${cfg.spreadsheetId}/values:batchUpdate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: [
          { range: `'${cfg.tab}'!A${planned.targetRow}:C${planned.targetRow}`, values: [guardFormulaRow(planned.row.slice(0, 3))] },
          { range: `'${cfg.tab}'!E${planned.targetRow}:U${planned.targetRow}`, values: [guardFormulaRow(planned.row.slice(4))] },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) throw new Error(`Sheets row write failed (HTTP ${res.status})`);
  // Readback verify the written row.
  const readback = await readValues(cfg, `'${cfg.tab}'!A${planned.targetRow}:U${planned.targetRow}`, fetchImpl);
  const written = readback[0] || [];
  for (const [idx, name] of [[0, 'Status'], [1, 'Tower1'], [5, 'Ticket #'], [6, 'Issue'], [16, 'Notes'], [17, 'CreateTicket'], [20, 'SendCount']]) {
    if (!cellMatches(written[idx], planned.row[idx])) {
      throw new Error(`Readback mismatch on ${name}: wrote ${JSON.stringify(planned.row[idx])}, read ${JSON.stringify(written[idx])}`);
    }
  }
  const entry = {
    ts: new Date().toISOString(),
    sheet_row: planned.targetRow,
    status: planned.row[0],
    tower1: planned.row[1],
    tower2: planned.row[2],
    ticket: planned.row[5] || '',
    issue: planned.row[6],
    priority: planned.row[18],
    tech: planned.row[15],
    send_count: planned.row[20] || '',
  };
  // High-confidence-duplicate alert-only write — record what it duplicates so
  // the audit trail shows the row is a follow-up alert on an existing ticket.
  if (planned.duplicate) {
    entry.duplicate_alert_only = true;
    entry.duplicate_row = planned.duplicate.row;
    entry.duplicate_ticket = planned.duplicate.ticket || '';
  }
  audit(entry);
  return { ok: true, ...entry, audit_file: 'logs/tracker_sheet_audit.jsonl' };
}

// --- resend path -------------------------------------------------------------
// A resend is the SAME row sent again: update whatever is wrong, then bump Send
// Count (N8N watches it for a change) so the automation picks the row up. v1 had
// no path for it, so a row whose ticket was deleted and whose info was corrected
// was stuck as a dead live row blocking the duplicate gate.

const SONAR_GRAPHQL_PATH = '/api/graphql';

function sonarBase(env = process.env) {
  const envUrl = (env.SONAR_BASE_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  try {
    const prof = JSON.parse(readFileSync(resolve(ROOT, 'site-pack', 'profile.json'), 'utf8'));
    const base = ((prof.org || {}).sonar_base_url || '').trim();
    if (base) return base.replace(/\/+$/, '');
  } catch { /* no profile: the check reports itself as skipped */ }
  return '';
}

// Punctuation, spacing and case drift never decide a duplicate.
export function normalizeName(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// The sheet automation names a tracker ticket "<City>, <ST> - <device or tower>:
// <Issue>" (live examples: "Hutchinson,  MN - Luethens: Recover",
// "Teutopolis,  IL - T-Town 2 Wente: Link Misaligned"). The city half comes from
// the Tower Directory, so the helper matches the part the row owns, by token:
// the whole issue, plus either a full tower name or enough of the row's
// town_device to identify the same link (abbreviations like AP/WaveLR differ).
const NAME_STOPWORDS = new Set(['ap', 'st', 'to', 'at', 'the', 'and', 'of']);

export function nameTokens(value) {
  return normalizeName(value).split(' ').filter((t) => t.length >= 2 && !NAME_STOPWORDS.has(t));
}

export function subjectMatches(subject, data) {
  const inSubject = new Set(nameTokens(subject));
  const issue = nameTokens(data.issue);
  if (!issue.length || !issue.every((t) => inSubject.has(t))) return false;
  const towerHit = [data.tower1, data.tower2].some((name) => {
    const tokens = nameTokens(name);
    return tokens.length > 0 && tokens.every((t) => inSubject.has(t));
  });
  if (towerHit) return true;
  return nameTokens(data.town_device).filter((t) => inSubject.has(t)).length >= 2;
}

export function similarOpenTickets(tickets, data) {
  return (tickets || []).filter((t) => subjectMatches(t.subject, data));
}

/** Open (OPEN / PENDING_INTERNAL) Sonar tickets that would duplicate this row.
 *  Explicit token/base/fetch so tests stay offline; failure is reported, not thrown
 *  upward unclassified (the caller records it and carries on loudly). */
export async function findOpenSimilarTickets(data, {
  token = process.env.SONAR_TOKEN,
  base = sonarBase(),
  fetchImpl = fetch,
  maxPages = 3,
} = {}) {
  const tok = String(token || '').trim();
  const url = base ? `${base}${SONAR_GRAPHQL_PATH}` : '';
  if (!tok || !url) {
    return {
      checked: false,
      reason: tok ? 'no Sonar base URL (SONAR_BASE_URL or site-pack profile)' : 'SONAR_TOKEN not set',
      matches: [],
    };
  }
  const query = `query openTickets($page: Int!) {
    tickets(search: { string_fields: [
      { attribute: "status", search_value: "OPEN", match: true },
      { attribute: "status", search_value: "PENDING_INTERNAL", match: true }
    ] }, paginator: { page: $page, records_per_page: 500 }) {
      entities { id subject status }
      page_info { total_count }
    }
  }`;
  const entities = [];
  for (let page = 1; page <= maxPages; page++) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables: { page } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Sonar GraphQL failed (HTTP ${res.status})`);
    const body = await res.json();
    if (body.errors?.length) {
      throw new Error(`Sonar GraphQL error: ${body.errors.map((e) => e.message).join('; ').slice(0, 200)}`);
    }
    const conn = body.data?.tickets;
    if (!conn) throw new Error('Sonar response has no tickets connection');
    entities.push(...(conn.entities || []));
    const total = Number(conn.page_info?.total_count ?? 0);
    if (!conn.entities?.length || entities.length >= total) break;
  }
  return { checked: true, scanned: entities.length, matches: similarOpenTickets(entities, data) };
}

/** Rewrite row `row` in place with `data` and increment its Send Count.
 *  Gates: TRACKER_ACCESS=write + TRACKER_WRITE_ENABLED + --confirm-write true.
 *  Refuses when the row already produced a ticket, when another live row is the
 *  same towers+issue, and when Sonar has an open ticket for the same towers+issue. */
export async function resendRow(cfg, row, data, {
  confirmWrite = false,
  allowTicketExists = false,
  allowOpenSimilar = false,
  sonar = {},
} = {}, fetchImpl = fetch) {
  if (cfg.access !== 'write') throw new Error('TRACKER_ACCESS is not write; escalate to Editor grant + ACCESS=write first');
  if (!cfg.writeEnabled) throw new Error('TRACKER_WRITE_ENABLED is not true; write kill switch is off');
  if (!confirmWrite) throw new Error('Resend requires --confirm-write true (deliberate CLI gate)');
  const headerRows = await readValues(cfg, `'${cfg.tab}'!A1:AT1`, fetchImpl);
  const mismatches = checkHeaderSignature(headerRows[0] || []);
  if (mismatches.length) {
    throw new Error(`Header signature drift — refusing to write: ${JSON.stringify(mismatches)}`);
  }
  const current = (await readValues(cfg, `'${cfg.tab}'!A${row}:U${row}`, fetchImpl))[0] || [];
  // A row the operator cleared for a resend keeps its Send Count / Processed
  // Count history (that is how the backend tracks it) — those columns are not
  // content, so "empty" only means never used at all.
  const previousSendCount = Number(String(current[20] ?? '').trim()) || 0;
  if (isRowEmpty(current) && previousSendCount === 0) {
    throw new Error(`Row ${row} is empty and has no Send Count history — nothing to resend; use append for a new row`);
  }
  const currentTicket = String(current[5] ?? '').trim();
  if (currentTicket && !allowTicketExists) {
    throw new Error(
      `Row ${row} already produced ticket ${currentTicket} — resending would create a second ticket. Reuse that ticket, or pass --allow-ticket-exists true if the automation lost it`,
    );
  }
  const dropdowns = await fetchDropdowns(cfg, fetchImpl);
  const { errors, priority, tech } = validateTicket(data, dropdowns);
  if (errors.length) throw new Error(`Ticket validation failed: ${errors.join('; ')}`);
  const duplicate = await findDuplicate(cfg, data, fetchImpl, { ignoreRow: row });
  if (duplicate && data.create_ticket !== false) {
    throw new Error(
      `Duplicate live row ${duplicate.row} (status ${duplicate.status}, ticket ${duplicate.ticket || 'none yet'}) — refusing second ticket. High-confidence duplicate: reuse the existing ticket ${duplicate.ticket || '(see row)'}, append new info to it, and file the alert as an alert-only row (create_ticket:false + ticket:${duplicate.ticket || '<existing #>'})`,
    );
  }
  // Sonar-side guard: a row can be the only live sheet row and still duplicate a
  // ticket a human filed by hand. Skipped for alert-only rows (no ticket is made).
  let sonarCheck = { checked: false, reason: 'not run (alert-only row)', matches: [] };
  if (data.create_ticket !== false) {
    try {
      sonarCheck = await findOpenSimilarTickets(data, sonar);
    } catch (err) {
      sonarCheck = { checked: false, reason: `unavailable: ${err.message}`, matches: [] };
    }
    if (sonarCheck.matches?.length && !allowOpenSimilar) {
      const listed = sonarCheck.matches.slice(0, 5)
        .map((t) => `#${t.id} ${t.subject} (${t.status})`).join('; ');
      throw new Error(
        `Similar ticket already open in Sonar — ${listed}. Resending row ${row} would duplicate it: reuse that ticket (or file alert-only), or pass --allow-open-similar true after confirming it is a different event`,
      );
    }
  }
  const sendCount = previousSendCount + 1;
  const rowValues = buildRow(data, priority, tech, { sendCount });
  const token = await tokenFor(cfg, GOOGLE_SHEETS, fetchImpl);
  const res = await fetchImpl(
    `${SHEETS_API}/${cfg.spreadsheetId}/values:batchUpdate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: [
          { range: `'${cfg.tab}'!A${row}:C${row}`, values: [guardFormulaRow(rowValues.slice(0, 3))] },
          { range: `'${cfg.tab}'!E${row}:U${row}`, values: [guardFormulaRow(rowValues.slice(4))] },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) throw new Error(`Sheets row write failed (HTTP ${res.status})`);
  const readback = await readValues(cfg, `'${cfg.tab}'!A${row}:U${row}`, fetchImpl);
  const written = readback[0] || [];
  for (const [idx, name] of [[0, 'Status'], [1, 'Tower1'], [2, 'Tower2'], [5, 'Ticket #'], [6, 'Issue'], [16, 'Notes'], [17, 'CreateTicket'], [20, 'SendCount']]) {
    if (!cellMatches(written[idx], rowValues[idx])) {
      throw new Error(`Readback mismatch on ${name}: wrote ${JSON.stringify(rowValues[idx])}, read ${JSON.stringify(written[idx])}`);
    }
  }
  const entry = {
    ts: new Date().toISOString(),
    action: 'resend',
    sheet_row: row,
    status: rowValues[0],
    tower1: rowValues[1],
    tower2: rowValues[2],
    ticket: rowValues[5] || '',
    issue: rowValues[6],
    priority: rowValues[18],
    tech: rowValues[15],
    previous_send_count: previousSendCount,
    send_count: String(sendCount),
    sonar_check: sonarCheck.checked ? `scanned ${sonarCheck.scanned} open tickets` : sonarCheck.reason,
    sonar_open_similar: (sonarCheck.matches || []).map((t) => String(t.id)),
  };
  audit(entry);
  return { ok: true, ...entry, audit_file: 'logs/tracker_sheet_audit.jsonl' };
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseRowArg(v, command = 'wait-for-ticket') {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n <= 0) throw new Error(`${command} requires --row <positive integer>`);
  return n;
}

export function parseMsArg(v, flag) {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n <= 0) throw new Error(`wait-for-ticket requires --${flag} <positive integer ms>`);
  return n;
}

export async function waitForTicket(cfg, row, { intervalMs = 60000, timeoutMs = 600000, sleepImpl = defaultSleep } = {}, fetchImpl = fetch) {
  const headerRows = await readValues(cfg, `'${cfg.tab}'!A1:AT1`, fetchImpl);
  const mismatches = checkHeaderSignature(headerRows[0] || []);
  if (mismatches.length) {
    throw new Error(`Header signature drift — refusing to wait: ${JSON.stringify(mismatches)}`);
  }
  const rowVals = await readValues(cfg, `'${cfg.tab}'!A${row}:R${row}`, fetchImpl);
  const cells = rowVals[0] || [];
  if (String(cells[17] ?? '').trim().toUpperCase() !== 'TRUE') {
    throw new Error(`tracker_sheet: row ${row} is not a created ticket (Create Ticket is not TRUE) — refusing to wait`);
  }
  const start = Date.now();
  for (;;) {
    const eVals = await readValues(cfg, `'${cfg.tab}'!F${row}`, fetchImpl);
    const ticket = String(eVals?.[0]?.[0] ?? '').trim();
    if (ticket) return { ok: true, sheet_row: row, ticket };
    const waitedS = Math.round((Date.now() - start) / 1000);
    if (Date.now() - start >= timeoutMs) {
      audit({ ts: new Date().toISOString(), sheet_row: row, waited_s: waitedS, result: 'timeout' });
      throw new Error(`tracker_sheet: no Ticket # in F${row} after ${Math.max(1, waitedS)}s`);
    }
    await sleepImpl(intervalMs);
  }
}

export async function inspectSheet(cfg, fetchImpl = fetch) {
  const meta = await apiGet(
    cfg,
    '?fields=properties.title,sheets.properties',
    GOOGLE_SHEETS_READONLY,
    fetchImpl,
  );
  const tabs = (meta.sheets || []).map((s) => ({
    id: s.properties.sheetId,
    title: s.properties.title,
    rows: s.properties.gridProperties?.rowCount,
    cols: s.properties.gridProperties?.columnCount,
  }));
  const headerRows = await readValues(cfg, `'${cfg.tab}'!A1:AT1`, fetchImpl);
  const mismatches = checkHeaderSignature(headerRows[0] || []);
  const dropdowns = await fetchDropdowns(cfg, fetchImpl);
  const dataRows = await readValues(cfg, `'${cfg.tab}'!A2:A1000`, fetchImpl);
  // Count live (non-blank status or issue) rows without pulling everything.
  const af = await readValues(cfg, `'${cfg.tab}'!A2:G1000`, fetchImpl);
  const live = af.filter((r) => String(r[0] ?? '').trim() || String(r[6] ?? '').trim()).length;
  return {
    title: meta.properties?.title,
    tabs,
    header_columns: (headerRows[0] || []).length,
    header_signature: mismatches.length ? { ok: false, mismatches } : { ok: true },
    statuses: dropdowns.statuses,
    issue_count: dropdowns.issues.length,
    priorities: dropdowns.priorities,
    tower_count: dropdowns.towers.size,
    data_rows_scanned: dataRows.length,
    live_rows: live,
  };
}

// set-notes — post-filing Notes-cell update (operator method: reformatting a
// multi-link row's notes into per-link LINK #N blocks happens AFTER the ticket
// is created, so the row must be edited in place, not re-appended).
// Updates ONLY column Q on a row that has already sent (Send Count >= 1): a
// note edit must never re-fire the alert (Send Count U untouched) or fight the
// sheet automation (Ticket # F / Create Ticket R untouched). Empty rows and
// rows that have not sent yet are refused — those belong to plan-append.
export async function setNotes(cfg, rowNumber, notes, { confirmWrite = false } = {}, fetchImpl = fetch) {
  if (cfg.access !== 'write') throw new Error('TRACKER_ACCESS is not write; escalate to Editor grant + ACCESS=write first');
  if (!cfg.writeEnabled) throw new Error('TRACKER_WRITE_ENABLED is not true; write kill switch is off');
  if (!confirmWrite) throw new Error('set-notes requires --confirm-write true (deliberate CLI gate)');
  if (!Number.isInteger(rowNumber) || rowNumber <= 0) throw new Error('set-notes requires --row <positive integer>');
  if (!String(notes ?? '').trim()) throw new Error('set-notes refuses an empty notes value (a blank note is never a fix)');
  const headerRows = await readValues(cfg, `'${cfg.tab}'!A1:AT1`, fetchImpl);
  const mismatches = checkHeaderSignature(headerRows[0] || []);
  if (mismatches.length) throw new Error(`Header signature drift — refusing to write: ${JSON.stringify(mismatches)}`);
  const sheetRow = await readValues(cfg, `'${cfg.tab}'!A${rowNumber}:U${rowNumber}`, fetchImpl);
  const before = sheetRow[0] || [];
  if (isRowEmpty(before)) {
    throw new Error(`Row ${rowNumber} is empty — set-notes only edits rows a filer already sent; use plan-append to add a row`);
  }
  // Clearing a row for a resend leaves its Send Count, so that alone does not make it a filed row.
  if (!String(before[0] ?? '').trim() && !String(before[6] ?? '').trim()) {
    throw new Error(`Row ${rowNumber} has no Status and no Issue — it was cleared; put the notes into the resend instead`);
  }
  if (String(before[20] ?? '').trim() === '') {
    throw new Error(`Row ${rowNumber} has blank Send Count — it has not sent yet; edit it in plan/append instead (a set-notes on an unsent row fights the filer)`);
  }
  const oldNotes = String(before[16] ?? '');
  const newNotes = String(notes);
  if (oldNotes.trim() === newNotes.trim()) {
    return { ok: true, sheet_row: rowNumber, ticket: String(before[5] ?? '').trim(), changed: false, old_notes_chars: oldNotes.length, new_notes_chars: newNotes.length, audit_file: 'logs/tracker_sheet_audit.jsonl' };
  }
  const token = await tokenFor(cfg, GOOGLE_SHEETS, fetchImpl);
  const res = await fetchImpl(
    `${SHEETS_API}/${cfg.spreadsheetId}/values:batchUpdate`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: [{ range: `'${cfg.tab}'!Q${rowNumber}:Q${rowNumber}`, values: [[guardFormulaCell(newNotes)]] }],
      }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) throw new Error(`Sheets notes write failed (HTTP ${res.status})`);
  // Readback verify: exactly the Notes cell changed.
  const readback = await readValues(cfg, `'${cfg.tab}'!A${rowNumber}:U${rowNumber}`, fetchImpl);
  const after = readback[0] || [];
  if (!cellMatches(after[16], newNotes)) {
    throw new Error(`Readback mismatch on Notes: read ${JSON.stringify(String(after[16] ?? '').slice(0, 60))}`);
  }
  const entry = {
    ts: new Date().toISOString(),
    action: 'set_notes',
    sheet_row: rowNumber,
    ticket: String(before[5] ?? '').trim(),
    tower1: String(before[1] ?? '').trim(),
    tower2: String(before[2] ?? '').trim(),
    issue: String(before[6] ?? '').trim(),
    old_notes_chars: oldNotes.length,
    new_notes_chars: newNotes.length,
  };
  audit(entry);
  return { ok: true, ...entry, changed: true, send_count: String(before[20] ?? '').trim(), audit_file: 'logs/tracker_sheet_audit.jsonl' };
}

export async function exportTraining(cfg, outFile, fetchImpl = fetch) {
  const rows = await readValues(cfg, `'${cfg.tab}'!A2:R1000`, fetchImpl);
  const lines = [];
  for (const r of rows) {
    const g = (i) => String(r[i] ?? '').trim();
    if (!g(0) && !g(6)) continue;
    lines.push(
      JSON.stringify({
        status: g(0),
        tower1: g(1),
        tower2: g(2),
        town_device: g(4),
        issue: g(6),
        called: g(11).toUpperCase() === 'TRUE',
        texted: g(13).toUpperCase() === 'TRUE',
        tech: g(15),
        notes: g(16),
        priority: g(18),
      }),
    );
  }
  const out = outFile || resolve(ROOT, 'evals/golden/tracker_training.jsonl');
  const { writeFileSync } = await import('node:fs');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${lines.join('\n')}\n`);
  return { ok: true, rows: lines.length, out };
}

function parseArgs(argv) {
  const out = { command: argv[2] || '', data: null, confirmWrite: false, outFile: '', row: '', intervalMs: '', timeoutMs: '', notes: '', allowTicketExists: false, allowOpenSimilar: false };
  for (let i = 3; i < argv.length; i++) {
    if (argv[i] === '--data') out.data = JSON.parse(argv[++i]);
    else if (argv[i] === '--notes') out.notes = argv[++i];
    else if (argv[i] === '--confirm-write') out.confirmWrite = String(argv[++i]).toLowerCase() === 'true';
    else if (argv[i] === '--out') out.outFile = argv[++i];
    else if (argv[i] === '--row') out.row = argv[++i];
    else if (argv[i] === '--interval-ms') out.intervalMs = argv[++i];
    else if (argv[i] === '--timeout-ms') out.timeoutMs = argv[++i];
    else if (argv[i] === '--allow-ticket-exists') out.allowTicketExists = String(argv[++i]).toLowerCase() === 'true';
    else if (argv[i] === '--allow-open-similar') out.allowOpenSimilar = String(argv[++i]).toLowerCase() === 'true';
  }
  return out;
}

async function main() {
  loadEnvPrefixes(['TRACKER_', 'AGENT_NAME', 'SONAR_']);   // only these settings; the rest of .env is not read into the environment
  const args = parseArgs(process.argv);
  const cfg = loadConfig();
  if (args.command === 'inspect') {
    console.log(JSON.stringify(await inspectSheet(cfg), null, 2));
  } else if (args.command === 'plan-append') {
    if (!args.data) throw new Error('plan-append requires --data \'{...}\'');
    const planned = await planAppend(cfg, args.data);
    console.log(JSON.stringify({ target_row: planned.targetRow, planned_row_A_T: planned.row, priority: planned.priority, tech: planned.tech, duplicate: planned.duplicate || null }, null, 2));
  } else if (args.command === 'append') {
    if (!args.data) throw new Error('append requires --data \'{...}\'');
    console.log(JSON.stringify(await appendTicket(cfg, args.data, { confirmWrite: args.confirmWrite }), null, 2));
  } else if (args.command === 'resend') {
    if (!args.data) throw new Error("resend requires --data '{...}'");
    const row = parseRowArg(args.row, 'resend');
    console.log(JSON.stringify(await resendRow(cfg, row, args.data, {
      confirmWrite: args.confirmWrite,
      allowTicketExists: args.allowTicketExists,
      allowOpenSimilar: args.allowOpenSimilar,
    }), null, 2));
  } else if (args.command === 'wait-for-ticket') {
    const row = parseRowArg(args.row);
    const opts = {};
    if (args.intervalMs) opts.intervalMs = parseMsArg(args.intervalMs, 'interval-ms');
    if (args.timeoutMs) opts.timeoutMs = parseMsArg(args.timeoutMs, 'timeout-ms');
    console.log(JSON.stringify(await waitForTicket(cfg, row, opts)));
  } else if (args.command === 'export-training') {
    console.log(JSON.stringify(await exportTraining(cfg, args.outFile || ''), null, 2));
  } else if (args.command === 'set-notes') {
    const row = parseRowArg(args.row, 'set-notes');
    if (!String(args.notes || '').trim()) throw new Error("set-notes requires --notes '<text>'");
    console.log(JSON.stringify(await setNotes(cfg, row, args.notes, { confirmWrite: args.confirmWrite }), null, 2));
  } else {
    throw new Error('Usage: node scripts/tracker_sheet.mjs inspect | plan-append --data \'{...}\' | append --data \'{...}\' --confirm-write true | resend --row <n> --data \'{...}\' --confirm-write true [--allow-ticket-exists true] [--allow-open-similar true] | set-notes --row <n> --notes \'<text>\' --confirm-write true | wait-for-ticket --row <n> [--interval-ms <ms>] [--timeout-ms <ms>] | export-training [--out file]');
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`tracker_sheet: ${err.message}`);
    process.exit(1);
  });
}
