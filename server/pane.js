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
 * transcript: it only pipes bytes). The pane's environment is an allowlist that structurally cannot carry
 * the write flags or the credential passphrase, so no device write can be planned or executed from inside
 * a pane even if a prompt tries. Reads of the checkout are the point; writes are the person's own
 * workspace.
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

const PANE_TERM = 'xterm-256color';
const PANE_PATH = '/ws/pane';
const INPUT_MAX_BYTES = 8192;
const RING_MAX_BYTES = 512 * 1024;
const AUDIT_MAX_BYTES = 8 * 1024 * 1024;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

// The pane's environment, by allowlist. TERM/HOME/USER/TMPDIR are set below, never taken from the hub's
// own environment. Nothing matching PANE_ENV_DENY can be forwarded, not even when PANE_ENV names it: the
// write flags, the credential passphrase and the hub's own secrets stay out of a pane by construction.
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
  const sessions = new Map(); // handle -> session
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

  /** Workspace + private home for one person, created 0700 the first time they open a pane. */
  function prepareWorkspace(handle) {
    const root = paneDir(handle);
    const home = path.join(root, 'home');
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

  function kill(session, reason) {
    if (session.dead) return;
    session.dead = true;
    clearTimeout(session.idleTimer);
    clearTimeout(session.maxTimer);
    clearTimeout(session.detachTimer);
    clearTimeout(session.killTimer);
    const ms = now() - session.startedAt;
    log('Pane session ending', {
      handle: session.handle, reason, session_ms: ms,
      bytes_in: session.bytesIn, bytes_out: session.bytesOut,
    });
    audit({ event: 'close', handle: session.handle, role: session.role, reason, session_ms: ms,
      bytes_in: session.bytesIn, bytes_out: session.bytesOut });
    if (sessions.get(session.handle) === session) sessions.delete(session.handle);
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
      sandboxed: session.sandboxed,
    });
    const screen = session.ring.text();
    if (screen) send(session, { t: 'd', d: screen });
  }

  function startSession(handle, role, ws) {
    const { root, home, tmp } = prepareWorkspace(handle);
    const sessionId = 'ses_pane_' + crypto.randomBytes(6).toString('hex');
    const sandbox = cfg.sandbox || null;
    // Under the sandbox the CLI is not started directly: the wrapper builds a private mount namespace
    // (read-only checkout, masked secrets, this person's directory, private /tmp) and drops to the pane
    // user. The paths the agent sees are the wrapper's, not the host's.
    const visibleHome = sandbox ? path.join(sandbox.mount, 'home') : home;
    const visibleRepo = sandbox ? path.join(sandbox.mount, 'repo') : null;
    const visibleNode = sandbox ? path.join(sandbox.mount, 'node') : null;
    const env = paneEnv(process.env, {
      home: visibleHome,
      tmp: sandbox ? '/tmp' : tmp,
      user: handle,
      extra: cfg.envExtra,
      sessionId,
      repo: visibleRepo,
      nodeBin: visibleNode ? path.join(visibleNode, 'bin') : undefined,
    });
    // The wrapper reads this before it drops privileges: it is the host-side path of the runtime it has to
    // bind into the namespace.
    if (sandbox && sandbox.nodePrefix) env.PANE_SANDBOX_NODE = sandbox.nodePrefix;
    const cwd = root;
    const command = sandbox ? sandbox.script : cfg.command;
    const args = sandbox
      ? [handle, root, sandbox.repo, cfg.command, ...cfg.args]
      : cfg.args;
    let child;
    try {
      child = pty.spawn(command, args, {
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
      handle, role, pty: child, ws: null, cols: cfg.cols, rows: cfg.rows,
      ring: makeRing(RING_MAX_BYTES), startedAt: now(), lastInputAt: now(),
      bytesIn: 0, bytesOut: 0, dead: false,
      workspace: sandbox ? visibleRepo : cwd,
      home: visibleHome,
      sandboxed: Boolean(sandbox),
      idleTimer: null, maxTimer: null, detachTimer: null, killTimer: null,
    };
    sessions.set(handle, session);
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
      clearTimeout(session.idleTimer);
      clearTimeout(session.maxTimer);
      clearTimeout(session.detachTimer);
      const ms = now() - session.startedAt;
      log('Pane process exited', { handle, exit_code: exitCode, session_ms: ms });
      audit({ event: 'close', handle, role, reason: 'exit', exit_code: exitCode, session_ms: ms,
        bytes_in: session.bytesIn, bytes_out: session.bytesOut });
      if (sessions.get(handle) === session) sessions.delete(handle);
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
    log('Pane session started', { handle, role, command: path.basename(cfg.command), cols: cfg.cols, rows: cfg.rows });
    audit({ event: 'open', handle, role, remote: session.remote || null });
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
      if (!origin || (cfg.publicUrl && origin !== cfg.publicUrl)) return deny(socket, 403, 'origin mismatch');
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
      const existing = sessions.get(who.handle);
      if (!existing && sessions.size >= cfg.maxSessions) {
        audit({ event: 'denied', handle: who.handle, role: who.role, reason: 'capacity', remote });
        return deny(socket, 503, `the hub is running its maximum of ${cfg.maxSessions} panes; try again shortly`);
      }
      if (shuttingDown) return deny(socket, 503, 'the hub is shutting down');

      wss.handleUpgrade(req, socket, head, (ws) => {
        const session = sessions.get(who.handle);
        if (session && !session.dead) {
          session.role = who.role;
          session.remote = remote;
          attachSocket(session, ws);
          session.lastInputAt = now();
          armIdle(session);
          log('Pane session reattached', { handle: who.handle, role: who.role });
          audit({ event: 'attach', handle: who.handle, role: who.role, remote });
          return;
        }
        try {
          startSession(who.handle, who.role, ws);
        } catch (err) {
          send({ ws }, { t: 'exit', reason: 'spawn_failed' });
          closeSocket({ ws }, 1011, 'spawn failed');
        }
      });
    },

    /** The person ends their own pane (button in the console). */
    closeHandle(handle, reason) {
      const session = sessions.get(handle);
      if (!session) return false;
      kill(session, reason || 'closed');
      return true;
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

module.exports = { createPane, paneEnv, makeRing, PANE_PATH, PANE_TERM, PANE_ENV_DENY, clampInt };
