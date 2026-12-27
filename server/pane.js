'use strict';
/**
 * Agent pane: a per-tech terminal in the console, running the agent CLI the hub already uses.
 *
 * Why a PTY and not a chat box: the harnesses this hub is built for (OpenCode, freebuff, Claude Code)
 * are full-screen TUIs. They draw with cursor addressing, so a browser chat bubble cannot carry them
 * faithfully; a terminal emulator can. The console page therefore embeds a vendored xterm renderer and
 * this module owns the other half: one PTY per person, its own workspace and home directory, and the
 * gate that decides who may open one.
 *
 * Isolation model (model A): every person gets a PRIVATE pty, a PRIVATE workspace and a PRIVATE home, so
 * conversations, session files and credentials never cross between techs (the relay never stores a
 * transcript: it only pipes bytes). The pane's environment is an allowlist, and what a personal pane may
 * hold beyond that is a per-member scope the roster decides (scripts/team.py `set-pane`): `read` gets the
 * organization's read credentials, `write` adds the device-write flags, `admin` adds a writable checkout
 * for repo and site-pack work. The scope is resolved here, at session start, and the hub never accepts
 * one above the person's role. A viewer's pane is always read-only, and the shared account tab is always
 * read-scope: it gets the organization's read credentials, never a write flag or an exact-device binding.
 * Reads of the checkout are the point; writes are the person's own workspace (or, for admin, their own clone).
 *
 * With `PANE_SANDBOX=1` that model is enforced by the kernel, not by convention: each session starts
 * through deploy/pane-sandbox.sh, which builds a private mount namespace holding a read-only checkout
 * with .env, the credential store and other people's pane directories masked, a private /tmp, and drops
 * to the unprivileged pane user with every capability set emptied. Without the sandbox a pane runs as the
 * hub's own user and the separation is the per-directory one above plus the harness's permission model;
 * the startup check says which of the two an install is using.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const { PANE_SCOPES, paneScopeFor, clampScope } = require('./roster');

/**
 * Batch (unattended) org context: the same `.noc` layout a pane gets, at top level so the hub's
 * batch runner can build it without a pane session. `admin` scope = byte-for-byte copy (the batch
 * agent is the operator's own automation and still plans gated writes, which need exact-device
 * bindings); the copy lives in the batch home, never as a link to the hub's store.
 */
async function prepareBatchOrgContext(orgHome, visibleHome, opts = {}) {
  const nocDir = path.join(orgHome, '.noc');
  const visibleNoc = path.join(visibleHome, '.noc');
  fs.mkdirSync(nocDir, { recursive: true, mode: 0o700 });
  const owned = [];
  const storeFile = path.join(nocDir, 'credentials.enc');
  let store = false;
  fs.rmSync(storeFile, { force: true });
  let srcExists = false;
  try { srcExists = fs.statSync(opts.credentialsFile).isFile(); } catch (_) { /* no store on this install */ }
  if (srcExists) {
    // A store exists, so the copy must land: a silent miss leaves the sandboxed agent pointing at a
    // store that is not there, and writeBatchOrgContext callers rely on a throw here to fail closed.
    // (An install with no store at all still runs analysis-only, exactly as a pane does.)
    try {
      store = await writeScopedStore(opts.credentialsFile, storeFile, {
        scope: 'admin', handle: '', passphrase: opts.passphrase,
        log: opts.log || (() => {}),
      });
    } catch (err) {
      const wrapped = new Error(`batch credential store copy failed: ${err && err.message ? err.message : 'error'}`);
      wrapped.code = (err && err.code) || 'STORE_COPY_FAILED';
      throw wrapped;
    }
    if (!store || !fs.existsSync(storeFile)) {
      const wrapped = new Error('batch credential store copy failed: destination store was not written');
      wrapped.code = 'STORE_COPY_FAILED';
      throw wrapped;
    }
    owned.push(storeFile);
  }
  copyKnownHosts(opts.knownHostsFile, path.join(nocDir, 'known_hosts.json'), owned, { log: opts.log });
  const mcpConfig = {
    credentialStore: { path: path.join(visibleNoc, 'credentials.enc') },
    auditLog: { path: path.join(visibleNoc, 'mcp-audit.log') },
  };
  fs.writeFileSync(path.join(nocDir, 'server.json'), JSON.stringify(mcpConfig, null, 2) + '\n', { mode: 0o600 });
  owned.push(path.join(nocDir, 'server.json'));
  const dirs = ['state', 'logs'];
  for (const dir of dirs) fs.mkdirSync(path.join(nocDir, dir), { recursive: true, mode: 0o700 });
  if (opts.uid != null) {
    try {
      fs.chownSync(nocDir, opts.uid, opts.gid);
      for (const dir of dirs) fs.chownSync(path.join(nocDir, dir), opts.uid, opts.gid);
      for (const file of owned) fs.chownSync(file, opts.uid, opts.gid);
    } catch (err) { (opts.log || (() => {}))('Batch org context chown failed', { error: err && err.message }); }
  }
  return { nocDir, visibleNoc, store, knownHosts: fs.existsSync(path.join(nocDir, 'known_hosts.json')) };
}

/**
 * Give an org context its own writable copy of the hub's SSH host-key pins. The sandbox masks
 * mcp-server/config, so the MCP default path is missing there and tofu mode cannot save a new host key
 * (EACCES), which then blocks the connection as "Host denied (verification failed)". Best effort: an
 * install with no pin file yet still gets a writable path under .noc, where the tool records first use.
 */
function copyKnownHosts(src, dest, owned, opts = {}) {
  try { fs.rmSync(dest, { force: true }); } catch (_) { /* refreshed below, or created on first use */ }
  if (!src) return false;
  let st = null;
  try { st = fs.statSync(src); } catch (_) { /* no pin file yet: first use is recorded in the writable copy */ }
  if (!st || !st.isFile()) return false;
  try {
    fs.writeFileSync(dest, fs.readFileSync(src), { mode: 0o600 });
    fs.chmodSync(dest, 0o600);
    if (owned) owned.push(dest);
    return true;
  } catch (err) {
    (opts.log || (() => {}))('Known hosts copy failed', { error: err && err.message });
    return false;
  }
}

const PANE_TERM = 'xterm-256color';
const PANE_PATH = '/ws/pane';
const INPUT_MAX_BYTES = 8192;
const RING_MAX_BYTES = 512 * 1024;
const AUDIT_MAX_BYTES = 8 * 1024 * 1024;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const AGENT_ID_RE = /^[a-z][a-z0-9-]{0,23}$/;

/**
 * One session per person PER AGENT: the hub may offer both freebuff and OpenCode, and switching tabs
 * must not throw away the other agent's screen. The handle and the agent id are both constrained, so
 * `:` cannot appear in either and a key is unambiguous.
 */
function agentKey(handle, agent) {
  return String(handle) + ':' + String(agent);
}

/** The agents a pane offers, in tab order; the default is the single PANE_COMMAND install. */
function paneAgents(cfg) {
  const list = Array.isArray(cfg.agents) && cfg.agents.length
    ? cfg.agents
    : [{ id: cfg.agentId || 'agent', label: path.basename(cfg.command || 'agent'), command: cfg.command, args: cfg.args || [] }];
  return list.filter((a) => a && AGENT_ID_RE.test(String(a.id)) && typeof a.command === 'string' && a.command);
}

/** Resolve a bare command against PATH (or check an absolute path) without a shell. */
function whichCommand(command, envPath) {
  if (!command) return null;
  if (command.includes('/')) {
    try { fs.accessSync(command, fs.constants.X_OK); return path.resolve(command); } catch (_) { return null; }
  }
  for (const dir of String(envPath || process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, command);
    try { fs.accessSync(full, fs.constants.X_OK); return full; } catch (_) { /* next entry */ }
  }
  return null;
}

/**
 * Where an agent's binary lives inside the sandbox namespace. The node tree and the checkout are
 * already bound read-only, so a CLI under either is found there; anything else (for example the
 * OpenCode single-file binary under the hub's home) gets its own read-only directory bind. The bind
 * is derived from the configured command, never from a browser or a ticket.
 */
function sandboxAgentCommand(command, opts) {
  const host = whichCommand(command);
  if (!host) return { command, bind: null };
  let real = host;
  try { real = fs.realpathSync(host); } catch (_) { /* keep the unresolved path */ }
  const roots = [[opts.nodePrefix, path.join(opts.mount, 'node')], [opts.repo, path.join(opts.mount, 'repo')]];
  for (const [hostRoot, guestRoot] of roots) {
    if (!hostRoot) continue;
    const rel = path.relative(hostRoot, real);
    if (rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) {
      return { command: path.join(guestRoot, rel), bind: null };
    }
  }
  const dir = path.dirname(real);
  const guestDir = path.join(opts.mount, 'tools', String(opts.id));
  return { command: path.join(guestDir, path.basename(real)), bind: { host: dir, guest: guestDir } };
}

// The pane's environment, by allowlist. TERM/HOME/USER/TMPDIR are set below, never taken from the hub's
// own environment. Nothing matching PANE_ENV_DENY can be forwarded, not even when PANE_ENV names it: the
// hub's own secrets stay out of the allowlist by construction, and the organization's credentials are
// added afterwards only for a pane that has an org context.
// A tech's or lead's pane is a working NOC agent, so it also gets the organization's own service
// credentials: the ones a tech needs to read a device, a ticket, a route or a sheet. The shared account
// tab takes the same path, always in read scope, so the team's one signed-in CLI works as it does on the
// box. The hub's control secrets never travel with them -- no HUB_*, webhook, governance, broker or pane
// setting -- and the device-write flags stay out of a read pane. A viewer's pane never takes this path:
// it keeps the read-only sandbox and the `NOC_HUB_TOKEN` context instead.
const PANE_ORG_PREFIX = [
  'SONAR_', 'LIBRENMS_', 'MYMATE_', 'UISP_', 'OXIDIZED_', 'GOOGLE_', 'SHEETS_',
  'CALENDAR_', 'TRACKER_', 'DISPATCH_',
  'BTEST_', 'WAVE_GUI_', 'HETRIXTOOLS_', 'TEMP_OSPF_', 'RF_', 'NOC_SNMP_', 'NOC_MIKROTIK_', 'NOC_UBNT_',
];
const PANE_ORG_EXACT = new Set([
  'NOC_CREDENTIALS_ENC', 'NOC_MCP_PASSPHRASE', 'NOC_READ_ALLOWED_HOSTS',
]);
const PANE_ORG_DENY = /^(HUB_|WEBHOOK|GOVERNANCE|BROKER|PANE_)/;
const PANE_ORG_WRITE = /^NOC_WRITE_/;
// What may cross from a person's own connections into the shared account tab's session: the driving
// credentials only, so the paper trail names who was driving without carrying a personal grant, pool or flag.
const DRIVER_FIELDS = new Set(['SONAR_TOKEN', 'MYMATE_USER', 'MYMATE_PASS']);
// Names the hub itself rewrites to pane-local paths after the org context is prepared; a host path under
// these names must never be copied over the pane's own.
const PANE_HUB_OWNED = new Set(['NOC_CREDENTIALS_ENC', 'NOC_MCP_CONFIG', 'NOC_KNOWN_HOSTS_FILE', 'NOC_STATE_DIR',
  'NOC_LOG_DIR', 'NOC_SITE_PACK_DIR', 'NOC_PANE_REPO', 'NOC_PANE_CONTEXT', 'NOC_PANE_SCOPE', 'NOC_HUB_URL', 'NOC_HUB_TOKEN']);
// Masked inside the sandbox even where host permissions would allow a read (deploy/pane-sandbox.sh).
const PANE_MASKED_SUBTREES = ['.secrets', 'backups', 'mcp-server/config', 'logs/pane'];

/** The organization's context a pane may carry: service credentials, never the hub's own control secrets. */
function orgEnv(srcEnv, opts = {}) {
  const out = {};
  for (const [name, value] of Object.entries(srcEnv || {})) {
    if (typeof value !== 'string' || !value) continue;
    const wanted = PANE_ORG_EXACT.has(name) || PANE_ORG_PREFIX.some((p) => name.startsWith(p))
      || (opts.write && PANE_ORG_WRITE.test(name));
    if (!wanted || PANE_ORG_DENY.test(name)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Can uid/gid read this file, by permission bits alone? Walk every parent for traverse (x) and the file
 * for read (r). ACLs are ignored, so a false "no" is possible; a false "yes" is not (mode bits are the
 * floor every filesystem enforces).
 */
function paneReadableFile(file, uid, gid) {
  try {
    const real = fs.realpathSync(file);
    const parts = real.split(path.sep).filter(Boolean);
    let cur = path.sep;
    const st = (p) => { try { return fs.statSync(p); } catch { return null; } };
    for (const part of parts.slice(0, -1)) {
      cur = path.join(cur, part);
      const d = st(cur);
      if (!d) return false;
      if (!modeAllows(d.mode, uid, gid, 1, d.uid, d.gid)) return false; // x = traverse
    }
    const f = st(real);
    if (!f || !f.isFile()) return false;
    return modeAllows(f.mode, uid, gid, 4, f.uid, f.gid); // r = read
  } catch { return false; }
}

function modeAllows(mode, uid, gid, wantBit, owner, group) {
  const cls = uid === owner ? 2 : gid === group ? 1 : 0;
  const bits = (mode >> (cls * 3)) & 7;
  return (bits & wantBit) !== 0;
}

/**
 * A team secret the hub holds at a host path the pane user cannot read (under /root, behind a mask, or
 * plain wrong perms) is handed to the pane as an owner-only copy inside its own .noc, and the env var is
 * repointed at the copy. Personal connections (memberFiles) run afterwards and still win. Returns the
 * {VARNAME: visiblePath} map for the vars it copied; never throws for one bad file.
 */
function teamSecretCopies(srcEnv, opts = {}) {
  const out = {};
  if (!srcEnv || typeof srcEnv !== 'object') return out;
  const dir = opts.dir || '';
  const visibleDir = opts.visibleDir || dir;
  if (!dir) return out;
  const sandboxUid = opts.sandboxUid != null ? opts.sandboxUid : process.getuid();
  const sandboxGid = opts.sandboxGid != null ? opts.sandboxGid : process.getgid();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const org = orgEnv(srcEnv, { write: true });
  const bySource = new Map();
  for (const [name, value] of Object.entries(org)) {
    if (typeof value !== 'string' || !value) continue;
    if (PANE_HUB_OWNED.has(name)) continue;
    if (!value.startsWith('/')) continue;
    let real = null;
    try { real = fs.realpathSync(value); } catch { continue; }
    let st = null;
    try { st = fs.statSync(real); } catch { continue; }
    if (!st.isFile()) continue;
    const paneUid = sandboxUid;
    const readable = paneReadableFile(real, paneUid, sandboxGid);
    let masked = false;
    if (opts.repoRoot) {
      try {
        const root = fs.realpathSync(opts.repoRoot);
        if (real === root || real.startsWith(root + path.sep)) {
          const rel = path.relative(root, real).split(path.sep);
          if (rel.length === 1 && rel[0] === '.env') masked = true;
          else masked = PANE_MASKED_SUBTREES.some((m) => {
            const msegs = m.split('/');
            return rel.slice(0, msegs.length).join('/') === m;
          });
        }
      } catch { /* leave it to the readability result */ }
    }
    if (readable && !masked) continue;
    let target = bySource.get(real);
    if (!target) {
      const base = 'team-oauth-' + String(name).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') + '.json';
      target = path.join(visibleDir, base);
      try {
        const content = fs.readFileSync(real);
        fs.writeFileSync(target, content, { mode: 0o600 });
        fs.chmodSync(target, 0o600);
        if (opts.sandboxUid != null) {
          try { fs.chownSync(target, opts.sandboxUid, opts.sandboxGid); } catch { /* the scripts report access */ }
        }
        bySource.set(real, target);
      } catch (err) {
        log('Pane team secret copy failed', { name, error: err && err.message });
        continue;
      }
    }
    out[name] = target;
  }
  // Housekeeping: a secret that moved or was renamed leaves its old private copy behind; drop every
  // team copy in this pane's .noc that this session did not just (re)write, so nothing stale lingers.
  try {
    const keep = new Set(Object.values(out));
    for (const entry of fs.readdirSync(visibleDir)) {
      if (!entry.startsWith('team-oauth-')) continue;
      const stale = path.join(visibleDir, entry);
      if (keep.has(stale)) continue;
      try { fs.unlinkSync(stale); } catch { /* another session may own it; leave it */ }
    }
  } catch { /* best effort */ }
  return out;
}

// What a scoped pane may reach in the credential store. A read pane gets the infrastructure pools the
// read tools use (and never the customer CPE pools or the exact-device bindings, which only the gated
// writes need); a write pane gets the whole store; an admin pane gets an untouched copy. Both scoped
// variants drop credentials tagged `user:<someone-else>`, so a personal pool stays personal even though
// everyone's copy is encrypted with the shared passphrase. The shared account tab passes no handle, which
// drops every `user:*` credential: it is an account, not a person, and must not carry one tech's pool.
const READ_DEVICE_TYPES = new Set(['mikrotik-ssh', 'mikrotik-rest', 'ubnt-airos', 'ubnt-wave', 'ubnt-uisp']);

function filterStore(store, scope, handle) {
  if (scope === 'admin') return store;
  const own = 'user:' + String(handle || '').toLowerCase();
  const mine = (credential) => {
    const tags = Array.isArray(credential && credential.tags)
      ? credential.tags.map((tag) => String(tag).toLowerCase()) : [];
    const personal = tags.filter((tag) => tag.startsWith('user:'));
    return personal.length === 0 || personal.includes(own);
  };
  const groups = (Array.isArray(store.deviceTypes) ? store.deviceTypes : [])
    .filter((group) => group && (scope === 'write' || READ_DEVICE_TYPES.has(String(group.deviceType))))
    .map((group) => ({
      ...group,
      credentials: (Array.isArray(group.credentials) ? group.credentials : []).filter(mine),
    }))
    .filter((group) => group.credentials.length > 0);
  const kept = new Set(groups.map((group) => group.deviceType));
  const pools = {};
  for (const [deviceType, value] of Object.entries(store.pools || {})) {
    if (kept.has(deviceType)) pools[deviceType] = value;
  }
  return {
    ...store,
    deviceTypes: groups,
    exactDeviceCredentials: scope === 'write' && Array.isArray(store.exactDeviceCredentials)
      ? store.exactDeviceCredentials : [],
    pools,
  };
}

/**
 * Write the credential store this session may hold. An admin pane gets the store byte for byte; a
 * read or write pane gets a filtered copy, re-encrypted with the same passphrase, so nothing outside
 * its scope is in the file at all. When the copy cannot be scoped (no passphrase, unreadable store),
 * the pane gets NO store rather than a broader one: an analysis that cannot reach a device is a
 * visible limitation, a credential above the person's scope is not.
 */
async function writeScopedStore(srcFile, destFile, opts) {
  const { scope, handle, passphrase, log } = opts;
  if (scope === 'admin') {
    fs.copyFileSync(srcFile, destFile);
    fs.chmodSync(destFile, 0o600);
    return true;
  }
  if (!passphrase) return false;
  try {
    const { readStore, encryptStore } = await import('../scripts/cred_store.mjs');
    const { data } = readStore(srcFile, passphrase);
    const image = encryptStore(filterStore(data, scope, handle), passphrase, 'v2');
    fs.writeFileSync(destFile, image, { mode: 0o600 });
    fs.chmodSync(destFile, 0o600);
    return true;
  } catch (err) {
    log('Pane credential store could not be scoped', { error: err && err.message });
    return false;
  }
}

const PANE_ENV_EXACT = new Set([
  'PATH', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'COLORTERM',
  'NO_PROXY', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
  'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'PYTHONDONTWRITEBYTECODE', 'PYTHONUNBUFFERED',
  'PYTHONIOENCODING', 'SONAR_BASE_URL',
]);
const PANE_ENV_PREFIX = ['LC_', 'XDG_', 'EDITOR_', 'VISUAL_', 'GIT_'];
const PANE_ENV_DENY = /(WRITE|PASSPHRASE|SECRET|WEBHOOK|GOVERNANCE|BROKER|HUB_|TOKEN|_KEY|PASSWORD|COMMUNIT)/i;

// A pane is a person's own agent, not a service account: it never claims to be "batch" and it never
// inherits an unattended flag.
function paneEnv(srcEnv, opts) {
  const out = {};
  const extra = opts.extra || [];
  for (const [name, value] of Object.entries(srcEnv)) {
    if (typeof value !== 'string') continue;
    const allowed = PANE_ENV_EXACT.has(name) || PANE_ENV_PREFIX.some((p) => name.startsWith(p)) || extra.includes(name);
    if (!allowed || PANE_ENV_DENY.test(name)) continue;
    out[name] = value;
  }
  // The hub's own node directory goes first: agent CLIs are node programs with `#!/usr/bin/env node`, and
  // the service's PATH (systemd's default) does not contain the runtime the hub itself runs on. Under the
  // sandbox the same directory is reached through the namespace's read-only bind, not the host path.
  const nodeBin = opts.nodeBin || path.dirname(process.execPath);
  const parts = String(out.PATH || '').split(path.delimiter).filter(Boolean);
  if (nodeBin && !parts.includes(nodeBin)) parts.unshift(nodeBin);
  out.PATH = parts.join(path.delimiter);
  out.HOME = opts.home;
  out.USER = opts.user;
  out.LOGNAME = opts.user;
  out.TERM = PANE_TERM;
  out.TMPDIR = opts.tmp;
  out.NOC_PANE = '1';
  out.NOC_OPERATOR = opts.user;
  out.PANE_SESSION_ID = opts.sessionId;
  if (opts.repo) {
    // Sandboxed: these are the only paths that exist inside the pane, and the agent is told so.
    out.NOC_REPO_DIR = opts.repo;
    out.PANE_WORK_DIR = path.join(opts.home, 'work');
  }
  return out;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Ring buffer of pty output, replayed to a person who reconnects (a reload keeps the screen). */
function makeRing(maxBytes) {
  let chunks = [];
  let bytes = 0;
  return {
    push(text) {
      if (!text) return;
      chunks.push(text);
      bytes += text.length;
      while (bytes > maxBytes && chunks.length > 1) {
        bytes -= chunks[0].length;
        chunks.shift();
      }
      if (bytes > maxBytes) {
        // One chunk larger than the whole ring: keep its tail only.
        chunks = [chunks[0].slice(-maxBytes)];
        bytes = chunks[0].length;
      }
    },
    text() {
      return chunks.join('');
    },
    get bytes() {
      return bytes;
    },
  };
}

function auditLine(event) {
  return JSON.stringify(event) + '\n';
}

/**
 * @param {object} opts
 * @param {object} opts.cfg          resolved pane settings (see index.js)
 * @param {function} opts.log        structured logger
 * @param {function} opts.authorize  async (req) => { handle, role, email, remote } | null
 * @param {string} opts.auditFile    where open/close/deny records go
 * @param {string} opts.repoRoot     informational (shown in the ready frame)
 */
function createPane(opts) {
  const { cfg, log, authorize, auditFile, repoRoot } = opts;
  const now = opts.now || Date.now;
  const sessions = new Map(); // `${handle}:${agent}` -> session
  const agents = paneAgents(cfg);
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const defaultAgent = agentById.has(String(cfg.defaultAgent)) ? String(cfg.defaultAgent) : (agents[0] && agents[0].id);
  let wss = null;
  let pty = null;
  let shuttingDown = false;

  // Synchronous on purpose: an open/close record must be on disk before the session is gone, and it is
  // a handful of lines per shift, not a hot path.
  function audit(event) {
    try {
      fs.appendFileSync(auditFile, auditLine({ ts: new Date(now()).toISOString(), ...event }));
      if (fs.statSync(auditFile).size < AUDIT_MAX_BYTES) return;
      const kept = fs.readFileSync(auditFile, 'utf8').trimEnd().split('\n').slice(-2000).join('\n') + '\n';
      fs.writeFileSync(auditFile, kept);
    } catch (_) { /* auditing never breaks a session */ }
  }

  function paneDir(handle) {
    return path.join(cfg.dir, handle);
  }

  /**
   * Workspace + private home for one person, created 0700 the first time they open a pane. An agent that
   * names its own `home` (the shared NOC account pane) keeps every session in that one directory instead,
   * so the account is signed in there once. It is the same sandbox either way: the checkout stays
   * read-only and the hub's own secrets stay masked; the pane's scoped store lives in its own `.noc`.
   */
  function prepareWorkspace(handle, agent) {
    const shared = Boolean(agent && agent.home);
    const root = shared ? agent.home : paneDir(handle);
    const home = shared ? root : path.join(root, 'home');
    const tmp = path.join(root, 'tmp');
    const work = path.join(root, 'work');
    for (const dir of [cfg.dir, root, home, tmp, work]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const dir of [root, home, tmp, work]) {
      try { fs.chmodSync(dir, 0o700); } catch (_) { /* not ours to tighten */ }
    }
    // Sandboxed panes run as the unprivileged pane user, so its directory must belong to it and nothing
    // above it may be reachable: the hub (root) creates the tree, then hands this branch over.
    if (cfg.sandbox && cfg.sandboxUid != null) {
      try {
        fs.chownSync(root, cfg.sandboxUid, cfg.sandboxGid);
        for (const dir of [home, tmp, work]) fs.chownSync(dir, cfg.sandboxUid, cfg.sandboxGid);
      } catch (err) {
        log('Pane workspace chown failed', { handle, error: err && err.message });
      }
    }
    return { root, home, tmp, work };
  }

  /**
   * The organization's own context for one working pane (a person's, or the shared account): the
   * credential store limited to this session's scope (never a link to the hub's, so a session cannot
   * change what the next one reads), the MCP config
   * that points at that copy, and the state and log directories a run writes to. It all lives in the
   * pane's own home, which the sandbox already binds writable; the checkout stays read-only and the hub's
   * `.env` stays masked. Rebuilt at every session, so a rotated credential -- or a scope a lead just
   * lowered -- is what the pane finds the next time it opens.
   */
  async function prepareOrgContext(orgHome, visibleHome, scope, handle) {
    // `orgHome` is the directory that is this pane's HOME in the mode it runs in (the pane root under the
    // sandbox, the person's home without one), so `.noc` sits where `$HOME` leads and the namespace path
    // the environment names is the same file the hub just wrote.
    const nocDir = path.join(orgHome, '.noc');
    const visibleNoc = path.join(visibleHome, '.noc');
    fs.mkdirSync(nocDir, { recursive: true, mode: 0o700 });
    const owned = [];
    const storeFile = path.join(nocDir, 'credentials.enc');
    let store = false;
    try {
      fs.rmSync(storeFile, { force: true });
      store = await writeScopedStore(cfg.credentialsFile, storeFile, {
        scope, handle, passphrase: cfg.passphrase, log,
      });
      if (store) owned.push(storeFile);
    } catch (_) { /* an install without a store still analyses; the tool says why */ }
    // Host-key pins live beside the store: the sandbox masks mcp-server/config, so the tool writes its
    // own copy here (see copyKnownHosts) and the hub's pin file stays untouched.
    copyKnownHosts(cfg.knownHostsFile, path.join(nocDir, 'known_hosts.json'), owned, { log });
    // `NOC_MCP_CONFIG` is the MCP server's own config file, and its paths are the namespace's: the pane has
    // no other name for this directory.
    const mcpConfig = {
      credentialStore: { path: path.join(visibleNoc, 'credentials.enc') },
      auditLog: { path: path.join(visibleNoc, 'mcp-audit.log') },
    };
    fs.writeFileSync(path.join(nocDir, 'server.json'), JSON.stringify(mcpConfig, null, 2) + '\n', { mode: 0o600 });
    owned.push(path.join(nocDir, 'server.json'));
    const dirs = ['state', 'logs'];
    for (const dir of dirs) fs.mkdirSync(path.join(nocDir, dir), { recursive: true, mode: 0o700 });
    if (cfg.sandbox && cfg.sandboxUid != null) {
      try {
        fs.chownSync(nocDir, cfg.sandboxUid, cfg.sandboxGid);
        for (const dir of dirs) fs.chownSync(path.join(nocDir, dir), cfg.sandboxUid, cfg.sandboxGid);
        for (const file of owned) fs.chownSync(file, cfg.sandboxUid, cfg.sandboxGid);
      } catch (err) { log('Pane org context chown failed', { error: err && err.message }); }
    }
    return { nocDir, visibleNoc, store, knownHosts: fs.existsSync(path.join(nocDir, 'known_hosts.json')) };
  }

  /**
   * An admin pane's own checkout: a clone in the person's home, never the checkout the service runs from.
   * It exists so a lead's pane can edit the repo and the site pack and push a branch through the normal
   * remote-and-review process. Created once, refreshed from the hub checkout (read-only inside the
   * namespace) at each session, never fetched over the network with a hub credential.
   */
  function prepareAdminCheckout(home) {
    const dest = path.join(home, 'nocagent');
    try {
      if (!fs.existsSync(path.join(dest, '.git'))) {
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        execFileSync('git', ['clone', '--quiet', '--no-hardlinks', repoRoot, dest], { timeout: 120000 });
        // Pushes go where the team's pushes go, not back into the read-only checkout.
        try {
          const url = execFileSync('git', ['-C', repoRoot, 'remote', 'get-url', 'origin'],
            { encoding: 'utf8', timeout: 20000 }).trim();
          if (url) execFileSync('git', ['-C', dest, 'remote', 'set-url', 'origin', url], { timeout: 20000 });
          else execFileSync('git', ['-C', dest, 'remote', 'remove', 'origin'], { timeout: 20000 });
        } catch (_) { /* no origin: the clone is still useful for patches */ }
      } else {
        execFileSync('git', ['-C', dest, 'fetch', '--quiet', repoRoot], { timeout: 60000 });
      }
      if (cfg.sandbox && cfg.sandboxUid != null) {
        execFileSync('chown', ['-R', cfg.sandboxUid + ':' + cfg.sandboxGid, dest], { timeout: 120000 });
      }
      return dest;
    } catch (err) {
      log('Pane admin checkout unavailable', { error: err && err.message });
      return null;
    }
  }

  function kill(session, reason) {
    if (session.dead) return;
    session.dead = true;
    session.token = null;
    clearTimeout(session.idleTimer);
    clearTimeout(session.maxTimer);
    clearTimeout(session.detachTimer);
    clearTimeout(session.killTimer);
    const ms = now() - session.startedAt;
    log('Pane session ending', {
      handle: session.handle, agent: session.agent, reason, session_ms: ms,
      bytes_in: session.bytesIn, bytes_out: session.bytesOut,
    });
    audit({ event: 'close', handle: session.handle, role: session.role, agent: session.agent, reason, session_ms: ms,
      bytes_in: session.bytesIn, bytes_out: session.bytesOut, shared: session.shared || undefined });
    if (sessions.get(session.key) === session) sessions.delete(session.key);
    try { session.pty.kill(); } catch (_) { /* already gone */ }
    session.killTimer = setTimeout(() => {
      try { session.pty.kill('SIGKILL'); } catch (_) { /* already gone */ }
    }, 3000);
    session.killTimer.unref();
    send(session, { t: 'exit', reason });
    closeSocket(session, 1000, 'bye');
  }

  function closeSocket(session, code, reason) {
    if (!session.ws) return;
    const ws = session.ws;
    session.ws = null;
    try { ws.close(code, reason); } catch (_) { /* gone */ }
  }

  function send(session, message) {
    if (!session.ws || session.ws.readyState !== 1) return;
    try { session.ws.send(JSON.stringify(message)); } catch (_) { /* a slow client loses a frame, not the session */ }
  }

  function armIdle(session) {
    clearTimeout(session.idleTimer);
    const left = cfg.idleMs - (now() - session.lastInputAt);
    session.idleTimer = setTimeout(() => {
      const idleFor = now() - session.lastInputAt;
      if (idleFor < cfg.idleMs) return armIdle(session);
      send(session, { t: 'notice', reason: 'idle', detail: `closed after ${Math.round(cfg.idleMs / 60000)} minutes without input` });
      kill(session, 'idle');
    }, Math.max(1000, left));
    session.idleTimer.unref();
  }

  function attachSocket(session, ws) {
    // A reload opens a second socket while the first is still closing: the newest one wins, the pty and
    // its screen survive.
    if (session.ws && session.ws !== ws) {
      const old = session.ws;
      session.ws = null;
      try { old.close(4001, 'replaced'); } catch (_) { /* gone */ }
    }
    clearTimeout(session.detachTimer);
    session.ws = ws;
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const text = String(data);
      if (Buffer.byteLength(text) > INPUT_MAX_BYTES) return;
      let message = null;
      try { message = JSON.parse(text); } catch (_) { return; }
      if (!message || typeof message !== 'object') return;
      session.lastInputAt = now();
      if (message.t === 'i') {
        if (typeof message.d !== 'string') return;
        session.bytesIn += message.d.length;
        try { session.pty.write(message.d); } catch (_) { /* the pty exited under us */ }
      } else if (message.t === 'r') {
        const cols = clampInt(message.c, 20, 400, session.cols);
        const rows = clampInt(message.r, 5, 200, session.rows);
        if (cols === session.cols && rows === session.rows) return;
        session.cols = cols;
        session.rows = rows;
        try { session.pty.resize(cols, rows); } catch (_) { /* gone */ }
      } else if (message.t === 'b') {
        send(session, { t: 'd', d: session.ring.text() });
      }
    });
    ws.on('close', () => {
      if (session.ws !== ws) return;
      session.ws = null;
      if (session.dead) return;
      session.detachTimer = setTimeout(() => kill(session, 'detached'), cfg.detachGraceMs);
      session.detachTimer.unref();
    });
    ws.on('error', () => { /* close follows */ });
    send(session, {
      t: 'ready',
      handle: session.handle,
      role: session.role,
      cols: session.cols,
      rows: session.rows,
      started_at: new Date(session.startedAt).toISOString(),
      idle_minutes: Math.round(cfg.idleMs / 60000),
      max_hours: Math.round((cfg.maxMs / 3600000) * 10) / 10,
      workspace: session.workspace,
      home: session.home,
      shared: session.shared,
      context: session.context,
      scope: session.scope,
      sandboxed: session.sandboxed,
      agent: session.agent,
      agent_label: session.agentLabel,
    });
    const screen = session.ring.text();
    if (screen) send(session, { t: 'd', d: screen });
  }

  /** What a personal pane's session may hold: the roster's per-member scope, clamped to the role. */
  function scopeFor(handle, role) {
    const mode = cfg.orgWriteMode || (cfg.orgWrite === true ? 'on' : cfg.orgWrite === false ? 'off' : 'auto');
    if (mode === 'off') return 'read';
    const fromRoster = typeof cfg.memberScope === 'function' ? cfg.memberScope(handle, role) : null;
    if (PANE_SCOPES.includes(fromRoster)) {
      const scope = clampScope(role, fromRoster);
      return mode === 'on' && role !== 'viewer' && scope === 'read' ? 'write' : scope;
    }
    return paneScopeFor(handle, role, { repoRoot, writeMode: mode });
  }

  async function startSession(handle, role, ws, requestedAgent) {
    const agent = agentById.get(String(requestedAgent)) || agentById.get(defaultAgent);
    if (!agent) throw new Error('no agent is configured for this pane');
    const key = agentKey(handle, agent.id);
    const { root, home, tmp } = prepareWorkspace(handle, agent);
    const sessionId = 'ses_pane_' + crypto.randomBytes(6).toString('hex');
    // A token for this session alone: it lets the pane's CLI ask the hub for the organizational context it
    // is entitled to (site pack on disk, the connection registry) without any secret entering the pane.
    // The hub only ever answers reads, and the token dies with the session.
    const paneToken = crypto.randomBytes(32).toString('base64url');
    const sandbox = cfg.sandbox || null;
    // Under the sandbox the CLI is not started directly: the wrapper builds a private mount namespace
    // (read-only checkout, masked secrets, this person's directory, private /tmp) and drops to the pane
    // user. The paths the agent sees are the wrapper's, not the host's.
    const visibleHome = sandbox ? path.join(sandbox.mount, 'home') : home;
    const visibleRepo = sandbox ? path.join(sandbox.mount, 'repo') : null;
    const visibleNode = sandbox ? path.join(sandbox.mount, 'node') : null;
    // A tech's or lead's pane is a working NOC agent, and so is the shared account tab: it runs in the
    // team's own home (signed in once) and needs the organization's read credentials to do a task. It is
    // always `read`, whatever the opener's role or stored scope: no device-write flags and no
    // exact-device bindings, so every gated write still needs a personal pane allowed to plan it. A
    // viewer's pane stays credential-free and asks the hub for read-only context instead.
    const org = Boolean(cfg.orgContext) && (role === 'tech' || role === 'lead');
    const scope = agent.shared ? 'read' : (org ? scopeFor(handle, role) : 'read');
    // The directory that IS this pane's HOME in the mode it runs in: the pane root under the sandbox
    // (the wrapper binds it at <mount>/home), the private home without one. `.noc` and an admin clone
    // both sit here, so the path the environment names is the same file the hub wrote.
    const orgHome = sandbox ? root : home;
    // The shared account is not a person: an empty handle drops every personal (`user:*`) pool from its
    // copy, and keeps that copy the same whoever opens the tab.
    const orgContext = org ? await prepareOrgContext(orgHome, visibleHome, scope, agent.shared ? '' : handle) : null;
    const env = paneEnv(process.env, {
      home: visibleHome,
      tmp: sandbox ? '/tmp' : tmp,
      user: handle,
      extra: cfg.envExtra,
      sessionId,
      repo: visibleRepo,
      nodeBin: visibleNode ? path.join(visibleNode, 'bin') : undefined,
    });
    if (orgContext) {
      Object.assign(env, orgEnv(process.env, { write: scope !== 'read' }));
      // What this person connected for their own agent (Sonar, MyMate) replaces the organization's value
      // for the same name. A personal pane takes everything they connected; the shared account tab takes
      // only the driving connections (Sonar token, MyMate login) so the ticket and monitor paper trail
      // names the person who opened the tab, while a personal Google grant, device pool or write flag
      // still never crosses into the team account. Each opener's session carries their own values.
      if (cfg.memberEnv) {
        try {
          const mine = await cfg.memberEnv(handle);
          if (mine && typeof mine === 'object') {
            for (const [name, value] of Object.entries(mine)) {
              if (typeof value !== 'string' || !value) continue;
              if (agent.shared && !DRIVER_FIELDS.has(name)) continue;
              env[name] = value;
            }
          }
        } catch (err) {
          log('Pane member connection unavailable', { error: err && err.message });
        }
      }
      // The organization's own secret files (team OAuth and friends) may sit at a host path the pane
      // user cannot reach: hand the pane an owner-only copy in its own .noc and repoint the env var, so
      // the shared account tab and every personal pane read the same secret the hub holds. Personal
      // connections below still replace these names when their owner connected.
      if (cfg.teamFiles) {
        try {
          const files = await cfg.teamFiles(handle, { dir: orgContext.nocDir, visibleDir: orgContext.visibleNoc });
          if (files && typeof files === 'object') {
            for (const [name, value] of Object.entries(files)) {
              if (typeof value === 'string' && value) env[name] = value;
            }
          }
        } catch (err) {
          log('Pane team secret copies unavailable', { error: err && err.message });
        }
      }
      // A per-person Google refresh token becomes a private OAuth file in this pane's own .noc; the
      // hook returns the file paths the Google scripts read. The shared account tab never takes it.
      if (cfg.memberFiles && !agent.shared) {
        try {
          const files = await cfg.memberFiles(handle, { dir: orgContext.nocDir, visibleDir: orgContext.visibleNoc });
          if (files && typeof files === 'object') {
            for (const [name, value] of Object.entries(files)) {
              if (typeof value === 'string' && value) env[name] = value;
            }
          }
        } catch (err) {
          log('Pane member files unavailable', { error: err && err.message });
        }
      }
      env.NOC_PANE_CONTEXT = 'org';
      env.NOC_PANE_SCOPE = scope;
      env.NOC_CREDENTIALS_ENC = path.join(orgContext.visibleNoc, 'credentials.enc');
      env.NOC_KNOWN_HOSTS_FILE = path.join(orgContext.visibleNoc, 'known_hosts.json');
      env.NOC_MCP_CONFIG = path.join(orgContext.visibleNoc, 'server.json');
      env.NOC_STATE_DIR = path.join(orgContext.visibleNoc, 'state');
      env.NOC_LOG_DIR = path.join(orgContext.visibleNoc, 'logs');
      // The site pack lives inside the checkout the pane reads, never at the hub's host path (which the
      // sandbox does not mount). An admin pane works on its own clone instead.
      if (visibleRepo || repoRoot) env.NOC_SITE_PACK_DIR = path.join(visibleRepo || repoRoot, 'site-pack');
      if (scope === 'admin' && prepareAdminCheckout(orgHome)) {
        env.NOC_PANE_REPO = path.join(visibleHome, 'nocagent');
        env.NOC_SITE_PACK_DIR = path.join(env.NOC_PANE_REPO, 'site-pack');
      }
      // A lead's pane also changes the organization's own data: the sandbox rebinds the live site pack
      // writable (never the code), so a roster or settings change made in the pane is the hub's. The pack
      // is handed to the pane account first, because the hub's checkout is root-owned and a mount cannot
      // grant a permission the files do not have.
      if (sandbox && scope === 'admin') {
        const hostPack = path.join(sandbox.repo, 'site-pack');
        try {
          if (fs.statSync(hostPack).isDirectory()) {
            // Group write, not ownership: the hub stays the owner (so git and the service keep working),
            // and the pane account reaches the pack through its own group.
            if (cfg.sandboxUid != null) {
              try {
                execFileSync('chgrp', ['-R', cfg.sandboxGid, hostPack], { timeout: 120000 });
                execFileSync('chmod', ['-R', 'g+rwX', hostPack], { timeout: 120000 });
              } catch (err) {
                log('Pane site pack is not writable by the pane account', { error: err && err.message });
              }
            }
            env.PANE_SANDBOX_RW = hostPack + '=' + path.join(sandbox.mount, 'repo', 'site-pack');
          }
        } catch (_) { /* an install without a site pack has nothing to rebind */ }
      }
      if (cfg.passphrase) env.NOC_MCP_PASSPHRASE = cfg.passphrase;
    } else {
      env.NOC_PANE_CONTEXT = 'readonly';
      env.NOC_PANE_SCOPE = 'read';
    }
    if (cfg.hubUrl) {
      try { env.NOC_HUB_URL = String(typeof cfg.hubUrl === 'function' ? cfg.hubUrl() : cfg.hubUrl); } catch (_) { /* the script reports it */ }
      env.NOC_HUB_TOKEN = paneToken;
    }
    // The wrapper reads this before it drops privileges: it is the host-side path of the runtime it has to
    // bind into the namespace.
    if (sandbox && sandbox.nodePrefix) env.PANE_SANDBOX_NODE = sandbox.nodePrefix;
    const cwd = root;
    let executable = agent.command;
    let args = Array.isArray(agent.args) ? agent.args : [];
    if (sandbox) {
      // A CLI outside the node tree and the checkout (OpenCode is a single binary under the hub's home)
      // gets exactly its own directory bound read-only, never the home around it.
      const inside = sandboxAgentCommand(agent.command, {
        id: agent.id, nodePrefix: sandbox.nodePrefix, mount: sandbox.mount, repo: sandbox.repo,
      });
      executable = inside.command;
      if (inside.bind) env.PANE_SANDBOX_BINDS = inside.bind.host + '=' + inside.bind.guest;
    }
    const command = sandbox ? sandbox.script : executable;
    const spawnArgs = sandbox
      ? [handle, root, sandbox.repo, executable, ...args]
      : args;
    let child;
    try {
      child = pty.spawn(command, spawnArgs, {
        name: PANE_TERM,
        cols: cfg.cols,
        rows: cfg.rows,
        cwd,
        env,
      });
    } catch (err) {
      log('Pane spawn failed', { handle, command: path.basename(command), sandbox: Boolean(sandbox), error: err && err.message });
      audit({ event: 'denied', handle, role, reason: 'spawn_failed', detail: String(err && err.message || err) });
      throw err;
    }
    const session = {
      handle, key, role, agent: agent.id, agentLabel: agent.label, shared: Boolean(agent.shared),
      context: orgContext ? 'org' : 'readonly', scope, store: Boolean(orgContext && orgContext.store),
      token: paneToken, pty: child, ws: null, cols: cfg.cols, rows: cfg.rows,
      ring: makeRing(RING_MAX_BYTES), startedAt: now(), lastInputAt: now(),
      bytesIn: 0, bytesOut: 0, dead: false,
      workspace: sandbox ? visibleRepo : cwd,
      home: visibleHome,
      sandboxed: Boolean(sandbox),
      idleTimer: null, maxTimer: null, detachTimer: null, killTimer: null,
    };
    sessions.set(key, session);
    child.onData((chunk) => {
      session.bytesOut += chunk.length;
      session.ring.push(chunk);
      if (session.ws && session.ws.readyState === 1) {
        try { session.ws.send(JSON.stringify({ t: 'd', d: chunk })); } catch (_) { /* dropped frame */ }
      }
    });
    child.onExit(({ exitCode }) => {
      if (session.dead) return;
      session.dead = true;
      session.token = null;
      clearTimeout(session.idleTimer);
      clearTimeout(session.maxTimer);
      clearTimeout(session.detachTimer);
      const ms = now() - session.startedAt;
      log('Pane process exited', { handle, agent: agent.id, exit_code: exitCode, session_ms: ms });
      audit({ event: 'close', handle, role, agent: agent.id, reason: 'exit', exit_code: exitCode, session_ms: ms,
        bytes_in: session.bytesIn, bytes_out: session.bytesOut });
      if (sessions.get(key) === session) sessions.delete(key);
      send(session, { t: 'exit', reason: 'exit', code: exitCode });
      closeSocket(session, 1000, 'exit');
    });
    session.maxTimer = setTimeout(() => {
      send(session, { t: 'notice', reason: 'cap', detail: 'session reached its maximum length' });
      kill(session, 'max_length');
    }, cfg.maxMs);
    session.maxTimer.unref();
    armIdle(session);
    attachSocket(session, ws);
    log('Pane session started', { handle, agent: agent.id, role, scope, command: path.basename(executable), cols: cfg.cols, rows: cfg.rows });
    audit({ event: 'open', handle, role, agent: agent.id, remote: session.remote || null,
      shared: session.shared || undefined, context: session.context, scope });
    return session;
  }

  function deny(socket, status, message) {
    const body = JSON.stringify({ error: message });
    try {
      socket.write(
        `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 503 ? 'Service Unavailable' : 'Bad Request'}\r\n`
        + 'Connection: close\r\nContent-Type: application/json\r\n'
        + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
    } catch (_) { /* the client is already gone */ }
    try { socket.destroy(); } catch (_) { /* gone */ }
  }

  return {
    /** The live session a pane CLI is presenting its own token for, or null. Constant time on the value. */
    findByToken(value) {
      if (!value || typeof value !== 'string' || value.length < 20) return null;
      const given = Buffer.from(value);
      for (const session of sessions.values()) {
        if (session.dead || !session.token) continue;
        const want = Buffer.from(session.token);
        if (want.length === given.length && crypto.timingSafeEqual(want, given)) return session;
      }
      return null;
    },

    /** True when a browser may open a pane at all (config + module availability). */
    get enabled() {
      return Boolean(cfg.enabled && pty && wss);
    },

    get reason() {
      if (!cfg.enabled) return 'disabled';
      if (!pty) return 'pty_unavailable';
      if (!wss) return 'websocket_unavailable';
      return null;
    },

    load() {
      if (!cfg.enabled) return;
      if (opts.spawnPty) pty = { spawn: opts.spawnPty };
      else {
        try { pty = require('node-pty'); } catch (err) {
          log('Pane unavailable: node-pty did not load', { error: err && err.message });
          return;
        }
      }
      let WebSocketServer = opts.WebSocketServer;
      if (!WebSocketServer) {
        try { ({ WebSocketServer } = require('ws')); } catch (err) {
          log('Pane unavailable: ws did not load', { error: err && err.message });
          return;
        }
      }
      wss = new WebSocketServer({ noServer: true, maxPayload: INPUT_MAX_BYTES * 2, clientTracking: false });
    },

    /** Sessions, for the status endpoint (never the screen contents). */
    status() {
      const rows = [];
      for (const session of sessions.values()) {
        rows.push({
          handle: session.handle,
          agent: session.agent,
          shared: session.shared || undefined,
          scope: session.scope,
          started_at: new Date(session.startedAt).toISOString(),
          attached: Boolean(session.ws),
          idle_ms: now() - session.lastInputAt,
          bytes_in: session.bytesIn,
          bytes_out: session.bytesOut,
        });
      }
      return {
        enabled: this.enabled, reason: this.reason, max_sessions: cfg.maxSessions,
        sandboxed: Boolean(cfg.sandbox), sessions: rows,
      };
    },

    /** Called from the http server's `upgrade` event for PANE_PATH only. */
    async handleUpgrade(req, socket, head) {
      if (!this.enabled) return deny(socket, 503, 'agent pane is not enabled on this hub');
      // A browser cannot send headers on a WebSocket, so the signed session cookie is the only credential;
      // the Origin check makes a page on another site unable to borrow it.
      const origin = req.headers.origin;
      if (!origin || !cfg.publicUrl || origin !== cfg.publicUrl) return deny(socket, 403, 'origin mismatch'); // fail closed: a pane always has a public URL (OAuth requires it)
      let who = null;
      try { who = await authorize(req); } catch (err) {
        log('Pane authorization failed', { error: err && err.message });
      }
      const remote = (req.socket && req.socket.remoteAddress) || null;
      if (!who || !who.handle) {
        audit({ event: 'denied', reason: 'unauthenticated', remote });
        return deny(socket, 401, 'sign in first');
      }
      if (!['tech', 'lead'].includes(String(who.role))) {
        audit({ event: 'denied', handle: who.handle, role: who.role, reason: 'role', remote });
        return deny(socket, 403, 'the agent pane needs the tech role');
      }
      if (!HANDLE_RE.test(String(who.handle))) {
        audit({ event: 'denied', handle: String(who.handle).slice(0, 40), reason: 'handle', remote });
        return deny(socket, 403, 'unusable handle');
      }
      const requestedAgent = new URL(String(req.url || '/'), 'http://hub').searchParams.get('agent') || defaultAgent;
      if (!agentById.has(requestedAgent)) {
        audit({ event: 'denied', handle: who.handle, role: who.role, agent: requestedAgent.slice(0, 24), reason: 'agent', remote });
        return deny(socket, 403, 'unknown agent');
      }
      const key = agentKey(who.handle, requestedAgent);
      const existing = sessions.get(key);
      if (!existing && sessions.size >= cfg.maxSessions) {
        audit({ event: 'denied', handle: who.handle, role: who.role, reason: 'capacity', remote });
        return deny(socket, 503, `the hub is running its maximum of ${cfg.maxSessions} panes; try again shortly`);
      }
      if (shuttingDown) return deny(socket, 503, 'the hub is shutting down');

      wss.handleUpgrade(req, socket, head, (ws) => {
        const session = sessions.get(key);
        if (session && !session.dead) {
          session.role = who.role;
          session.remote = remote;
          attachSocket(session, ws);
          session.lastInputAt = now();
          armIdle(session);
          log('Pane session reattached', { handle: who.handle, agent: session.agent, role: who.role });
          audit({ event: 'attach', handle: who.handle, role: who.role, agent: session.agent, remote });
          return;
        }
        // Preparing the org context can await the credential store copy, so a failure arrives as a
        // rejection rather than a throw: either way the tab gets an exit frame and no session.
        startSession(who.handle, who.role, ws, requestedAgent).catch(() => {
          send({ ws }, { t: 'exit', reason: 'spawn_failed' });
          closeSocket({ ws }, 1011, 'spawn failed');
        });
      });
    },

    /** The person ends one of their own panes, or all of them when no agent is named. */
    closeHandle(handle, reason, agent) {
      let closed = false;
      for (const session of Array.from(sessions.values())) {
        if (session.handle !== handle) continue;
        if (agent && session.agent !== agent) continue;
        kill(session, reason || 'closed');
        closed = true;
      }
      return closed;
    },

    closeAll(reason) {
      shuttingDown = true;
      for (const session of Array.from(sessions.values())) kill(session, reason || 'shutdown');
      if (wss) {
        try { wss.close(); } catch (_) { /* already closed */ }
      }
    },

    /** SIGTERM then SIGKILL, without leaving nodes behind on a restart. */
    killAllSync() {
      shuttingDown = true;
      for (const session of Array.from(sessions.values())) {
        session.dead = true;
        try { session.pty.kill('SIGKILL'); } catch (_) { /* gone */ }
      }
      sessions.clear();
    },

    _paneEnvForTest: paneEnv,
  };
}

module.exports = {
  createPane, paneEnv, orgEnv, paneAgents, sandboxAgentCommand, whichCommand, agentKey, makeRing,
  filterStore, writeScopedStore, prepareBatchOrgContext,
  paneReadableFile, teamSecretCopies,
  PANE_PATH, PANE_TERM, PANE_ENV_DENY, clampInt,
};
