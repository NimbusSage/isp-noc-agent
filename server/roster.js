'use strict';
/**
 * The team roster, as the hub reads it: who is on it, and what that person's agent pane may hold.
 *
 * The roster itself belongs to scripts/team.py -- a lead changes it through that script (or the Team
 * page, which runs the script), and the site pack carries the file between installs. The hub only ever
 * reads it here, cached by mtime so a pane opening is not a Python process, and re-read the moment a
 * lead saves a change. A pane's scope is resolved at session start: the stored `pane.scope` when the
 * member has one, else the role default. The hub never lets a scope exceed the role (a tech cannot end
 * up with admin by editing the file by hand), and PANE_ORG_WRITE can still take writes away from
 * everybody or, as it always did, give them to every personal pane.
 */

const fs = require('fs');
const path = require('path');

const PANE_SCOPES = ['read', 'write', 'admin'];
const PANE_DEFAULT = { viewer: 'read', tech: 'read', lead: 'admin' };
const RANK = { read: 0, write: 1, admin: 2 };

/** Where the roster lives: NOC_TEAM_FILE, else <site pack>/team.json, where team.py also looks. */
function rosterPath(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const override = String(env.NOC_TEAM_FILE || '').trim();
  if (override) return override;
  const pack = String(env.NOC_SITE_PACK_DIR || '').trim();
  return path.join(pack || path.join(o.repoRoot || path.join(__dirname, '..'), 'site-pack'), 'team.json');
}

const cache = new Map(); // path -> { mtimeMs, size, data }

/** The parsed roster, or null when there is none. A malformed file is null too: nobody gains access. */
function readRoster(opts) {
  const file = rosterPath(opts);
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return null; }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.data;
  let data = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.members && typeof parsed.members === 'object') data = parsed;
  } catch (_) { /* an unreadable roster grants nobody a pane scope */ }
  cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, data });
  return data;
}

function memberEntry(handle, opts) {
  const roster = readRoster(opts);
  const key = String(handle || '').toLowerCase();
  const member = roster && roster.members ? roster.members[key] : null;
  return member && typeof member === 'object' ? member : null;
}

/** Clamp a stored scope to what the role may carry. Unknown roles get the least. */
function clampScope(role, scope) {
  const wanted = PANE_SCOPES.includes(scope) ? scope : (PANE_DEFAULT[role] || 'read');
  if (role === 'lead') return wanted;
  if (role === 'tech') return wanted === 'admin' ? 'write' : wanted;
  return 'read';
}

/**
 * The scope for one person's pane.
 *   mode 'off'  -- PANE_ORG_WRITE=0: every pane reads, whatever the roster says.
 *   mode 'on'   -- PANE_ORG_WRITE=1: every personal pane gets at least write (the old install-wide switch).
 *   mode 'auto' -- the roster (or the role default) decides.
 */
function paneScopeFor(handle, role, opts) {
  const o = opts || {};
  const member = memberEntry(handle, o);
  const stored = member && member.pane && typeof member.pane === 'object' ? member.pane.scope : '';
  let scope = clampScope(role, stored || (PANE_DEFAULT[role] || 'read'));
  const mode = o.writeMode === 'on' || o.writeMode === 'off' ? o.writeMode : 'auto';
  if (mode === 'off') return 'read';
  if (mode === 'on' && role !== 'viewer' && RANK[scope] < RANK.write) return 'write';
  return scope;
}

module.exports = { PANE_SCOPES, PANE_DEFAULT, rosterPath, readRoster, memberEntry, clampScope, paneScopeFor };
