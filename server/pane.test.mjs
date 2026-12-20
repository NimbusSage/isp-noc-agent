'use strict';
// The agent pane's gate and plumbing, without spawning a real CLI: a fake pty stands in for the
// terminal so these tests exercise exactly what the server does — env scrubbing, the WebSocket
// credential/origin/role checks, reattach, capacity and the exit path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { WebSocket } = require('ws');
const { createPane, paneEnv, orgEnv, makeRing, clampInt, sandboxAgentCommand, filterStore, PANE_PATH, paneReadableFile, teamSecretCopies } = require('./pane.js');
const { encryptStore, readStore } = await import('../scripts/cred_store.mjs');

const PUBLIC_URL = 'https://hub.example';
const COOKIE = '__Host-noc_session=stub';

function fakePty() {
  const state = { data: null, exit: null, writes: [], resizes: [], killed: 0 };
  return {
    state,
    onData(cb) { state.data = cb; },
    onExit(cb) { state.exit = cb; },
    write(d) { state.writes.push(d); },
    resize(c, r) { state.resizes.push([c, r]); },
    kill() { state.killed += 1; },
  };
}

async function harness(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-test-'));
  const ptys = [];
  const logs = [];
  const roles = opts.roles || { alice: 'tech', bob: 'tech', vera: 'viewer' };
  const pane = createPane({
    cfg: {
      enabled: opts.enabled !== false,
      command: 'fake-agent',
      args: [],
      cols: 100,
      rows: 30,
      maxSessions: opts.maxSessions || 2,
      idleMs: 60000,
      maxMs: 3600000,
      detachGraceMs: 50,
      envExtra: opts.envExtra || [],
      agents: opts.agents,
      defaultAgent: opts.defaultAgent,
      dir: path.join(dir, 'pane'),
      publicUrl: PUBLIC_URL,
      sandbox: opts.sandbox || null,
      sandboxUid: opts.sandboxUid,
      sandboxGid: opts.sandboxGid,
      hubUrl: () => PUBLIC_URL,
      orgContext: opts.orgContext,
      orgWrite: opts.orgWrite,
      orgWriteMode: opts.orgWriteMode,
      memberScope: opts.memberScope,
      credentialsFile: opts.credentialsFile,
      passphrase: opts.passphrase,
      memberEnv: opts.memberEnv,
      memberFiles: opts.memberFiles,
      teamFiles: opts.teamFiles,
    },
    log: (message, meta) => logs.push({ message, meta }),
    repoRoot: opts.repoRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    authorize: async (req) => {
      const raw = String(req.headers.cookie || '');
      if (!raw.includes(COOKIE)) return null;
      const handle = opts.handle || raw.split('handle=')[1];
      if (!handle) return null;
      return { handle, role: roles[handle] || 'guest', email: `${handle}@example.com` };
    },
    auditFile: path.join(dir, 'pane_audit.jsonl'),
    spawnPty: (command, args, options) => {
      const p = fakePty();
      p.command = command;
      p.args = args;
      p.options = options;
      ptys.push(p);
      return p;
    },
  });
  pane.load();
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket, head) => { pane.handleUpgrade(req, socket, head); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const sockets = new Set();
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  const close = async () => {
    pane.closeAll('test_over');
    pane.killAllSync();
    if (server.closeAllConnections) server.closeAllConnections();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { pane, server, port, ptys, dir, logs, close };
}

function connect(port, { origin = PUBLIC_URL, cookie = COOKIE, handle = 'alice', agent = null } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (handle) headers.cookie = `${headers.cookie || ''}${headers.cookie ? '; ' : ''}handle=${handle}`;
  const query = agent ? '?agent=' + encodeURIComponent(agent) : '';
  // `origin: null` means the client sends no Origin header at all.
  return new WebSocket(`ws://127.0.0.1:${port}${PANE_PATH}${query}`, { ...(origin ? { origin } : {}), headers });
}

function rejected(ws) {
  return new Promise((resolve, reject) => {
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('open', () => reject(new Error('connection was accepted, expected a refusal')));
    ws.on('error', () => {});
  });
}

function frames(ws) {
  const list = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const frame = JSON.parse(String(raw));
    list.push(frame);
    for (const w of waiters.splice(0)) w();
  });
  return {
    list,
    async until(predicate, label) {
      const deadline = Date.now() + 2000;
      for (;;) {
        const hit = list.find(predicate);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, 25); });
      }
    },
  };
}

test('the pane environment cannot carry write flags, secrets or a redefined identity', () => {
  const env = paneEnv({
    PATH: '/usr/bin', LANG: 'C.UTF-8', TERM: 'screen', HOME: '/root',
    NOC_WRITE_ALLOWED_HOSTS: '10.0.0.1', NOC_WRITE_POE: '1', NOC_MCP_PASSPHRASE: 'x',
    NOC_TICKET_WEBHOOK_AUTH_TOKEN: 'x', HUB_SESSION_SECRET: 'x', SONAR_TOKEN: 'x', WAVE_PASSWORD: 'x',
    NOC_PANE_STATE: 'kept-though-not-listed',
  }, { home: '/srv/pane/alice/home', tmp: '/srv/pane/alice/tmp', user: 'alice', sessionId: 'ses_pane_x', extra: ['NOC_WRITE_ALLOWED_HOSTS', 'SONAR_BASE_URL'] });

  assert.equal(env.PATH, `${path.dirname(process.execPath)}:/usr/bin`, 'the hub\'s node comes first, then the inherited PATH');
  assert.equal(env.LANG, 'C.UTF-8');
  assert.equal(env.TERM, 'xterm-256color', 'the pane sets its own TERM');
  assert.equal(env.HOME, '/srv/pane/alice/home', 'the pane gets a private home');
  assert.equal(env.USER, 'alice');
  assert.equal(env.NOC_PANE, '1');
  assert.equal(env.NOC_OPERATOR, 'alice');
  for (const name of ['NOC_WRITE_ALLOWED_HOSTS', 'NOC_WRITE_POE', 'NOC_MCP_PASSPHRASE',
    'NOC_TICKET_WEBHOOK_AUTH_TOKEN', 'HUB_SESSION_SECRET', 'SONAR_TOKEN', 'WAVE_PASSWORD', 'NOC_PANE_STATE']) {
    assert.equal(env[name], undefined, `${name} must never reach a pane, even when PANE_ENV names it`);
  }
});

test('the org context carries service credentials and never the hub\'s own secrets', () => {
  const src = {
    SONAR_API_TOKEN: 's', SONAR_BASE_URL: 'https://sonar.example', LIBRENMS_TOKEN: 'l', MYMATE_API_KEY: 'm',
    NOC_MCP_PASSPHRASE: 'p', NOC_CREDENTIALS_ENC: '/opt/noc/credentials.enc', NOC_READ_ALLOWED_HOSTS: '10.0.0.0/8',
    NOC_WRITE_ALLOWED_HOSTS: '10.0.0.1', NOC_WRITE_POE: '1',
    HUB_SESSION_SECRET: 'x', HUB_OAUTH_CLIENT_SECRET: 'x', NOC_TICKET_WEBHOOK_AUTH_TOKEN: 'x',
    WEBHOOK_TOKEN: 'x', GOVERNANCE_TOKEN: 'x', BROKER_TOKEN: 'x', PANE_SHARED_HOME: '/srv/noc/team',
  };
  const read = orgEnv(src);
  assert.equal(read.SONAR_API_TOKEN, 's');
  assert.equal(read.MYMATE_API_KEY, 'm');
  assert.equal(read.NOC_MCP_PASSPHRASE, 'p');
  assert.equal(read.NOC_READ_ALLOWED_HOSTS, '10.0.0.0/8');
  for (const name of ['NOC_WRITE_ALLOWED_HOSTS', 'NOC_WRITE_POE', 'HUB_SESSION_SECRET', 'HUB_OAUTH_CLIENT_SECRET',
    'NOC_TICKET_WEBHOOK_AUTH_TOKEN', 'WEBHOOK_TOKEN', 'GOVERNANCE_TOKEN', 'BROKER_TOKEN', 'PANE_SHARED_HOME']) {
    assert.equal(read[name], undefined, `${name} is the hub's own control secret, not org context`);
  }
  assert.equal(orgEnv(src, { write: true }).NOC_WRITE_ALLOWED_HOSTS, '10.0.0.1', 'an operator can opt device writes in');
});

const PASSPHRASE = 'passphrase-value';

/** A store with an infrastructure pool, someone else's personal entry, customer CPE and an exact binding. */
function storeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-store-'));
  const file = path.join(dir, 'credentials.enc');
  fs.writeFileSync(file, encryptStore({
    version: 1,
    deviceTypes: [
      {
        deviceType: 'mikrotik-ssh',
        credentials: [
          { name: 'infra', username: 'noc', password: 'x', priority: 0, tags: [] },
          { name: 'bobs-own', username: 'bob', password: 'x', priority: 0, tags: ['user:bob'] },
        ],
      },
      { deviceType: 'ubnt-wave', credentials: [{ name: 'wave', username: 'noc', password: 'x', priority: 0, tags: [] }] },
      { deviceType: 'customer-airos', credentials: [{ name: 'cpe', username: 'noc', password: 'x', priority: 0, tags: [] }] },
    ],
    exactDeviceCredentials: [{
      deviceType: 'mikrotik-ssh', deviceId: 'mt-1', host: '10.0.0.9',
      credential: { name: 'exact', username: 'noc', password: 'x', priority: 0, tags: [] },
    }],
  }, PASSPHRASE, 'v2'));
  return { dir, file };
}

test('a tech pane gets a store narrowed to its read scope, its own state, and the handle as operator', async () => {
  const store = storeFixture();
  const sandbox = { script: '/repo/deploy/pane-sandbox.sh', repo: '/srv/hub/NocAgent', mount: '/srv/noc/mnt', nodePrefix: '/opt/node' };
  const h = await harness({ sandbox, sandboxUid: 0, sandboxGid: 0, orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE });
  const ws = connect(h.port);
  const seen = frames(ws);
  const ready = await seen.until((f) => f.t === 'ready', 'ready');

  assert.equal(ready.context, 'org');
  assert.equal(ready.scope, 'read', 'a tech pane reads unless a lead grants more');
  const env = h.ptys[0].options.env;
  assert.equal(env.NOC_PANE_CONTEXT, 'org');
  assert.equal(env.NOC_PANE_SCOPE, 'read');
  assert.equal(env.PANE_SANDBOX_RW, undefined, 'only an admin pane gets a writable site pack');
  assert.equal(env.NOC_OPERATOR, 'alice', 'the roster knows who is working');
  assert.equal(env.NOC_SITE_PACK_DIR, '/srv/noc/mnt/repo/site-pack', 'the site pack is the one in the read-only checkout');
  assert.equal(env.NOC_CREDENTIALS_ENC, path.join('/srv/noc/mnt/home', '.noc', 'credentials.enc'));
  assert.equal(fs.existsSync(path.join(h.dir, 'pane', 'alice', '.noc', 'credentials.enc')), true,
    'the path the pane is told is the file the hub wrote');
  assert.equal(env.NOC_MCP_CONFIG, '/srv/noc/mnt/home/.noc/server.json');
  assert.equal(env.NOC_MCP_PASSPHRASE, PASSPHRASE);
  assert.equal(env.NOC_STATE_DIR, '/srv/noc/mnt/home/.noc/state');
  assert.equal(env.NOC_LOG_DIR, '/srv/noc/mnt/home/.noc/logs');
  assert.equal(env.NOC_WRITE_POE, undefined, 'a read pane has no device-write flags');
  assert.equal(env.HUB_SESSION_SECRET, undefined);
  assert.equal(env.NOC_HUB_URL, PUBLIC_URL);
  assert.equal(typeof env.NOC_HUB_TOKEN, 'string');

  // Under the sandbox the pane's HOME is its own directory, so .noc sits at its root host-side and at the
  // namespace's home path inside it: the two names must be the same file.
  const nocDir = path.join(h.dir, 'pane', 'alice', '.noc');
  const scoped = readStore(path.join(nocDir, 'credentials.enc'), PASSPHRASE).data;
  assert.deepEqual(scoped.deviceTypes.map((g) => g.deviceType).sort(), ['mikrotik-ssh', 'ubnt-wave'],
    'a read pane gets the infrastructure pools, not customer CPE');
  assert.deepEqual(scoped.deviceTypes.find((g) => g.deviceType === 'mikrotik-ssh').credentials.map((c) => c.name), ['infra'],
    'someone else\'s personal credential is not in this pane');
  assert.equal(scoped.exactDeviceCredentials.length, 0, 'exact bindings are only for the gated writes');
  const mcp = JSON.parse(fs.readFileSync(path.join(nocDir, 'server.json'), 'utf8'));
  assert.equal(mcp.credentialStore.path, '/srv/noc/mnt/home/.noc/credentials.enc');
  assert.equal(mcp.auditLog.path, '/srv/noc/mnt/home/.noc/mcp-audit.log');
  assert.equal(fs.statSync(path.join(nocDir, 'server.json')).mode & 0o777, 0o600);
  for (const dir of ['state', 'logs']) assert.equal(fs.statSync(path.join(nocDir, dir)).isDirectory(), true);

  const audit = fs.readFileSync(path.join(h.dir, 'pane_audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(audit.find((e) => e.event === 'open').context, 'org');
  assert.equal(audit.find((e) => e.event === 'open').scope, 'read');
  await h.close();
  fs.rmSync(store.dir, { recursive: true, force: true });
});

test('a lead pane is admin: the whole store and its own writable checkout', async () => {
  const store = storeFixture();
  const h = await harness({ roles: { alice: 'lead' }, orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE });
  let ready;
  try {
    ready = await frames(connect(h.port)).until((f) => f.t === 'ready', 'ready');
  } catch (err) {
    throw new Error(err.message + ' ' + JSON.stringify(h.logs));
  }
  assert.equal(ready.scope, 'admin');
  const env = h.ptys[0].options.env;
  assert.equal(env.NOC_PANE_SCOPE, 'admin');
  const copied = readStore(env.NOC_CREDENTIALS_ENC, PASSPHRASE).data;
  assert.equal(copied.exactDeviceCredentials.length, 1, 'an admin pane gets the store as it is');
  assert.deepEqual(copied.deviceTypes.map((g) => g.deviceType).sort(), ['customer-airos', 'mikrotik-ssh', 'ubnt-wave']);
  assert.equal(env.NOC_PANE_REPO, env.HOME + '/nocagent', JSON.stringify(h.logs));
  assert.equal(fs.existsSync(path.join(env.NOC_PANE_REPO, '.git')), true, 'a lead pane has its own checkout to branch from');
  assert.equal(env.NOC_SITE_PACK_DIR, path.join(env.NOC_PANE_REPO, 'site-pack'));
  await h.close();
  fs.rmSync(store.dir, { recursive: true, force: true });
});

test('a sandboxed admin pane\'s checkout sits at the path the pane is told', async () => {
  const store = storeFixture();
  // The writable bind is the sandbox's own directory: a throwaway checkout with a site pack, so the
  // test never changes permissions in the real repository.
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-sandbox-repo-'));
  fs.mkdirSync(path.join(repo, 'site-pack'), { recursive: true });
  const sandbox = { script: '/repo/deploy/pane-sandbox.sh', repo, mount: '/srv/noc/mnt', nodePrefix: '/opt/node' };
  const h = await harness({ sandbox, sandboxUid: 0, sandboxGid: 0, roles: { alice: 'lead' },
    orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE });
  await frames(connect(h.port)).until((f) => f.t === 'ready', 'ready');
  const env = h.ptys[0].options.env;
  assert.equal(env.NOC_PANE_REPO, '/srv/noc/mnt/home/nocagent');
  assert.equal(fs.existsSync(path.join(h.dir, 'pane', 'alice', 'nocagent', '.git')), true,
    'the namespace home is the pane root, so the clone is there too');
  assert.equal(env.NOC_SITE_PACK_DIR, '/srv/noc/mnt/home/nocagent/site-pack');
  assert.equal(env.PANE_SANDBOX_RW, path.join(repo, 'site-pack') + '=/srv/noc/mnt/repo/site-pack',
    'the sandbox rebinds the live site pack writable for an admin pane');
  await h.close();
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(store.dir, { recursive: true, force: true });
});

test('a scope above the role is clamped, and write brings the write flags', async () => {
  const store = storeFixture();
  process.env.NOC_WRITE_POE = '1';
  process.env.NOC_WRITE_ALLOWED_HOSTS = '10.0.0.1';
  try {
    const h = await harness({
      handle: 'bob', roles: { bob: 'tech' },
      orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE,
      memberScope: () => 'admin',
    });
    const ready = await frames(connect(h.port, { handle: 'bob' })).until((f) => f.t === 'ready', 'ready');
    assert.equal(ready.scope, 'write', 'a tech granted admin is clamped to write');
    const env = h.ptys[0].options.env;
    assert.equal(env.NOC_WRITE_POE, '1');
    assert.equal(env.NOC_WRITE_ALLOWED_HOSTS, '10.0.0.1');
    const scoped = readStore(env.NOC_CREDENTIALS_ENC, PASSPHRASE).data;
    assert.equal(scoped.exactDeviceCredentials.length, 1, 'a write pane keeps the exact bindings the write tools need');
    await h.close();
  } finally {
    delete process.env.NOC_WRITE_POE;
    delete process.env.NOC_WRITE_ALLOWED_HOSTS;
    fs.rmSync(store.dir, { recursive: true, force: true });
  }
});

test('PANE_ORG_WRITE=0 takes writes away from every pane, even a lead\'s', async () => {
  const store = storeFixture();
  const h = await harness({
    roles: { alice: 'lead' }, orgContext: true, orgWriteMode: 'off',
    credentialsFile: store.file, passphrase: PASSPHRASE, memberScope: () => 'admin',
  });
  const ready = await frames(connect(h.port)).until((f) => f.t === 'ready', 'ready');
  assert.equal(ready.scope, 'read');
  assert.equal(h.ptys[0].options.env.NOC_WRITE_POE, undefined);
  await h.close();
  fs.rmSync(store.dir, { recursive: true, force: true });
});

test('the store filter keeps only the scope and never another person\'s credential', () => {
  const data = readStore(storeFixture().file, PASSPHRASE).data;
  const read = filterStore(data, 'read', 'alice');
  assert.deepEqual(read.deviceTypes.map((g) => g.deviceType).sort(), ['mikrotik-ssh', 'ubnt-wave']);
  const write = filterStore(data, 'write', 'bob');
  assert.equal(write.exactDeviceCredentials.length, 1);
  assert.deepEqual(write.deviceTypes.find((g) => g.deviceType === 'mikrotik-ssh').credentials.map((c) => c.name), ['infra', 'bobs-own'],
    'bob keeps his own tagged credential');
  assert.equal(filterStore(data, 'admin', 'alice'), data, 'admin is the untouched store');
});

test('the shared tab carries the hub\'s read-only credentials, never a write', async () => {
  const store = storeFixture();
  const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-shared-'));
  const agents = [
    { id: 'freebuff', label: 'freebuff', command: 'fake-agent', args: [] },
    { id: 'shared', label: 'NOC agent (shared)', command: 'fake-agent', args: [], home: sharedHome, shared: true },
  ];
  // A lead with an admin scope still gets a read-only tab: the shared account is not that person.
  const h = await harness({
    roles: { alice: 'lead' }, agents, orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE,
    memberScope: () => 'admin',
  });

  const shared = connect(h.port, { handle: 'alice', agent: 'shared' });
  const sharedReady = await frames(shared).until((f) => f.t === 'ready', 'shared ready');
  assert.equal(sharedReady.shared, true);
  assert.equal(sharedReady.context, 'org', 'the shared account works like a session on the box');
  assert.equal(sharedReady.scope, 'read', 'the shared account never writes');
  const sharedEnv = h.ptys[0].options.env;
  assert.equal(sharedEnv.NOC_PANE_CONTEXT, 'org');
  assert.equal(sharedEnv.NOC_PANE_SCOPE, 'read');
  assert.equal(sharedEnv.NOC_OPERATOR, 'alice', 'a post is still the person who opened the tab');
  assert.equal(typeof sharedEnv.NOC_HUB_TOKEN, 'string');
  assert.equal(sharedEnv.NOC_MCP_PASSPHRASE, PASSPHRASE);
  assert.equal(sharedEnv.NOC_CREDENTIALS_ENC, path.join(sharedHome, '.noc', 'credentials.enc'));
  for (const name of ['NOC_WRITE_POE', 'NOC_WRITE_ALLOWED_HOSTS']) {
    assert.equal(sharedEnv[name], undefined, `${name} never reaches the shared account`);
  }

  const scoped = readStore(path.join(sharedHome, '.noc', 'credentials.enc'), PASSPHRASE).data;
  assert.deepEqual(scoped.deviceTypes.map((g) => g.deviceType).sort(), ['mikrotik-ssh', 'ubnt-wave'],
    'the shared account gets the infrastructure pools, not customer CPE');
  assert.deepEqual(scoped.deviceTypes.find((g) => g.deviceType === 'mikrotik-ssh').credentials.map((c) => c.name), ['infra'],
    'no personal pool travels into the shared account');
  assert.equal(scoped.exactDeviceCredentials.length, 0, 'exact bindings are only for the gated writes');
  await h.close();
  fs.rmSync(store.dir, { recursive: true, force: true });
  fs.rmSync(sharedHome, { recursive: true, force: true });
});

test('a personal pane carries its own Sonar token; the shared tab posts as the driver', async () => {
  const store = storeFixture();
  const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-personal-'));
  const agents = [
    { id: 'freebuff', label: 'freebuff', command: 'fake-agent', args: [] },
    { id: 'shared', label: 'NOC agent (shared)', command: 'fake-agent', args: [], home: sharedHome, shared: true },
  ];
  const previous = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = 'team-sonar-token';
  const h = await harness({
    roles: { alice: 'tech' }, agents, orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE,
    memberEnv: async (handle) => (handle === 'alice'
      ? { SONAR_TOKEN: 'alice-personal-token', MYMATE_USER: 'alice@example.com', MYMATE_PASS: 'alice-mymate-pass' }
      : {}),
    memberFiles: async (handle, ctx) => {
      if (handle !== 'alice') return {};
      const file = path.join(ctx.dir, 'google-oauth.json');
      fs.writeFileSync(file, JSON.stringify({ refresh_token: 'alice-google-refresh' }), { mode: 0o600 });
      return {
        CALENDAR_OAUTH_FILE: path.join(ctx.visibleDir, 'google-oauth.json'),
        TRACKER_OAUTH_FILE: path.join(ctx.visibleDir, 'google-oauth.json'),
      };
    },
  });
  try {
    await frames(connect(h.port)).until((f) => f.t === 'ready', 'personal ready');
    const personalEnv = h.ptys[0].options.env;
    assert.equal(personalEnv.SONAR_TOKEN, 'alice-personal-token',
      'the person\'s own connection replaces the team token in their pane');
    assert.equal(personalEnv.MYMATE_USER, 'alice@example.com');
    assert.equal(personalEnv.MYMATE_PASS, 'alice-mymate-pass');
    const googleFile = path.join(h.dir, 'pane', 'alice', 'home', '.noc', 'google-oauth.json');
    assert.equal(personalEnv.CALENDAR_OAUTH_FILE, googleFile);
    assert.equal(personalEnv.TRACKER_OAUTH_FILE, personalEnv.CALENDAR_OAUTH_FILE);
    assert.equal(fs.existsSync(googleFile), true);

    const shared = connect(h.port, { handle: 'alice', agent: 'shared' });
    await frames(shared).until((f) => f.t === 'ready', 'shared ready');
    assert.equal(h.ptys[1].options.env.SONAR_TOKEN, 'alice-personal-token',
      'the shared tab posts as the person driving it: her token replaces the team one');
    assert.equal(h.ptys[1].options.env.MYMATE_USER, 'alice@example.com', 'and her MyMate login');
    assert.equal(h.ptys[1].options.env.MYMATE_PASS, 'alice-mymate-pass');
    assert.equal(h.ptys[1].options.env.CALENDAR_OAUTH_FILE, undefined, 'but never a personal Google file');
  } finally {
    await h.close();
    if (previous === undefined) delete process.env.SONAR_TOKEN;
    else process.env.SONAR_TOKEN = previous;
    fs.rmSync(store.dir, { recursive: true, force: true });
    fs.rmSync(sharedHome, { recursive: true, force: true });
  }
});

test('the output ring keeps the newest screen and drops the oldest', () => {
  const ring = makeRing(10);
  ring.push('abcd');
  ring.push('efgh');
  ring.push('ijkl');
  assert.equal(ring.text(), 'efghijkl');
  assert.equal(ring.bytes, 8);
  ring.push('0123456789ABCDEF');
  assert.equal(ring.text(), '6789ABCDEF', 'a chunk bigger than the ring keeps only its tail');
  assert.equal(ring.bytes, 10);
});

test('terminal geometry is clamped to something a pty can use', () => {
  assert.equal(clampInt(0, 20, 400, 80), 20);
  assert.equal(clampInt('900', 20, 400, 80), 400);
  assert.equal(clampInt('abc', 20, 400, 80), 80);
});

test('the pane is closed when it is not enabled', async () => {
  const h = await harness({ enabled: false });
  const ws = connect(h.port);
  assert.equal(await rejected(ws), 503);
  await h.close();
});

test('a browser without a session, a viewer and a foreign origin are all refused', async () => {
  const h = await harness();
  assert.equal(await rejected(connect(h.port, { cookie: null })), 401, 'no session cookie');
  assert.equal(await rejected(connect(h.port, { handle: 'vera' })), 403, 'viewer role');
  assert.equal(await rejected(connect(h.port, { origin: 'https://evil.example' })), 403, 'origin');
  assert.equal(await rejected(connect(h.port, { origin: null })), 403, 'a browser always sends an origin');
  assert.equal(h.ptys.length, 0, 'no pty is spawned for a refused connection');
  await h.close();
});

test('a tech gets a private workspace, input and resize reach the pty, output reaches the tab', async () => {
  const h = await harness();
  const ws = connect(h.port);
  const seen = frames(ws);
  const ready = await seen.until((f) => f.t === 'ready', 'ready');
  assert.equal(ready.handle, 'alice');
  assert.equal(ready.role, 'tech');
  assert.equal(ready.cols, 100);
  assert.equal(h.ptys.length, 1);
  assert.match(ready.workspace, /pane\/alice$/, 'the pty runs in the tech\'s own directory');
  // The workspace and home exist and are private.
  assert.equal(fs.statSync(ready.workspace).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(ready.workspace, 'home')).mode & 0o777, 0o700);

  ws.send(JSON.stringify({ t: 'i', d: 'hello\r' }));
  ws.send(JSON.stringify({ t: 'r', c: 132, r: 40 }));
  ws.send(JSON.stringify({ t: 'i', d: 'x'.repeat(9000) }), () => {});
  await seen.until(() => h.ptys[0].state.writes.length > 0, 'pty input');
  assert.deepEqual(h.ptys[0].state.writes, ['hello\r'], 'an oversized frame is dropped, not truncated into the pty');
  assert.deepEqual(h.ptys[0].state.resizes, [[132, 40]]);

  h.ptys[0].state.data('prompt> ');
  const out = await seen.until((f) => f.t === 'd', 'terminal output');
  assert.equal(out.d, 'prompt> ');
  await h.close();
});

test('a reload reattaches the same session and replays the screen', async () => {
  const h = await harness();
  const first = connect(h.port);
  const a = frames(first);
  await a.until((f) => f.t === 'ready', 'ready');
  h.ptys[0].state.data('still here');
  await a.until((f) => f.t === 'd', 'output');

  const second = connect(h.port);
  const b = frames(second);
  await b.until((f) => f.t === 'ready', 'ready on the new socket');
  assert.equal(h.ptys.length, 1, 'the pty is kept, not restarted');
  const replay = await b.until((f) => f.t === 'd', 'replayed screen');
  assert.equal(replay.d, 'still here');
  await h.close();
});

test('capacity is a hard limit across people, not per person', async () => {
  const h = await harness({ maxSessions: 1 });
  const first = connect(h.port, { handle: 'alice' });
  await frames(first).until((f) => f.t === 'ready', 'ready');
  assert.equal(await rejected(connect(h.port, { handle: 'bob' })), 503);
  await h.close();
});

test('ending a session closes the pty and the socket says why', async () => {
  const h = await harness();
  const ws = connect(h.port);
  const seen = frames(ws);
  await seen.until((f) => f.t === 'ready', 'ready');
  assert.equal(h.pane.closeHandle('alice', 'closed'), true);
  const exit = await seen.until((f) => f.t === 'exit', 'exit frame');
  assert.equal(exit.reason, 'closed');
  assert.equal(h.ptys[0].state.killed >= 1, true);
  const audit = fs.readFileSync(path.join(h.dir, 'pane_audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(audit.map((a) => a.event), ['open', 'close']);
  assert.equal(audit[1].reason, 'closed');
  await h.close();
});

test('an exited pty ends the session instead of leaving a dead pane', async () => {
  const h = await harness();
  const ws = connect(h.port);
  const seen = frames(ws);
  await seen.until((f) => f.t === 'ready', 'ready');
  h.ptys[0].state.exit({ exitCode: 0 });
  const exit = await seen.until((f) => f.t === 'exit', 'exit frame');
  assert.equal(exit.reason, 'exit');
  assert.equal(h.pane.status().sessions.length, 0);
  await h.close();
});

test('each agent gets its own pty, and one agent ending does not touch the other', async () => {
  const agents = [
    { id: 'freebuff', label: 'freebuff', command: 'fake-freebuff', args: [] },
    { id: 'opencode', label: 'opencode', command: 'fake-opencode', args: [] },
  ];
  const h = await harness({ agents, maxSessions: 4 });
  const free = connect(h.port, { agent: 'freebuff' });
  const freeSeen = frames(free);
  const readyFree = await freeSeen.until((f) => f.t === 'ready', 'freebuff ready');
  assert.equal(readyFree.agent, 'freebuff');

  const open = connect(h.port, { agent: 'opencode' });
  const openSeen = frames(open);
  const readyOpen = await openSeen.until((f) => f.t === 'ready', 'opencode ready');
  assert.equal(readyOpen.agent, 'opencode');
  assert.equal(h.ptys.length, 2, 'two agents, two ptys');
  assert.deepEqual([h.ptys[0].command, h.ptys[1].command], ['fake-freebuff', 'fake-opencode']);
  assert.equal(h.pane.status().sessions.length, 2);

  assert.equal(h.pane.closeHandle('alice', 'closed', 'opencode'), true);
  const exit = await openSeen.until((f) => f.t === 'exit', 'opencode exit');
  assert.equal(exit.reason, 'closed');
  assert.equal(h.pane.status().sessions.length, 1, 'freebuff keeps running');
  assert.equal(h.pane.closeHandle('bob', 'closed', 'freebuff'), false, 'someone else cannot close it');
  await h.close();
});

test('a shared agent runs every session in one home and is audited as shared', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-shared-'));
  const sharedHome = path.join(root, 'team');
  const agents = [
    { id: 'freebuff', label: 'freebuff', command: 'fake-freebuff', args: [] },
    { id: 'shared', label: 'NOC agent (shared)', command: 'fake-freebuff', args: ['--standalone'],
      home: sharedHome, shared: true },
  ];
  const h = await harness({ agents, maxSessions: 4 });
  try {
    const ws = connect(h.port, { agent: 'shared' });
    const seen = frames(ws);
    const ready = await seen.until((f) => f.t === 'ready', 'shared ready');
    assert.equal(ready.shared, true, 'the browser is told this is the shared account');
    assert.equal(ready.agent_label, 'NOC agent (shared)');
    assert.equal(h.ptys[0].options.cwd, sharedHome, 'the session runs in the account home, not the person one');
    assert.deepEqual(h.ptys[0].args, ['--standalone'], 'the agent args survive');

    const open = fs.readFileSync(path.join(h.dir, 'pane_audit.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line)).find((row) => row.event === 'open');
    assert.equal(open.shared, true, 'the audit says a shared session, not just a handle');
    assert.equal(open.agent, 'shared');
  } finally {
    await h.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unknown agent is refused before a pty exists', async () => {
  const agents = [{ id: 'freebuff', label: 'freebuff', command: 'fake-agent', args: [] }];
  const h = await harness({ agents });
  assert.equal(await rejected(connect(h.port, { agent: 'not-configured' })), 403);
  assert.equal(h.ptys.length, 0);
  await h.close();
});

test('a sandboxed agent outside the node tree gets only its own directory bound', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-bin-'));
  const binary = path.join(dir, 'opencode');
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const inside = sandboxAgentCommand(binary, {
    id: 'opencode', nodePrefix: '/opt/node', mount: '/srv/noc/mnt', repo: '/srv/hub/repo',
  });
  assert.equal(inside.command, '/srv/noc/mnt/tools/opencode/opencode');
  assert.deepEqual(inside.bind, { host: dir, guest: '/srv/noc/mnt/tools/opencode' });

  const node = sandboxAgentCommand(process.execPath, {
    id: 'freebuff', nodePrefix: path.dirname(path.dirname(process.execPath)), mount: '/srv/noc/mnt', repo: '/srv/hub/repo',
  });
  assert.equal(node.bind, null, 'a runtime already bound read-only needs no extra mount');
  assert.match(node.command, /^\/srv\/noc\/mnt\/node\//);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a sandboxed pane starts the wrapper, not the CLI, and gets only namespace paths', async () => {
  const sandbox = { script: '/repo/deploy/pane-sandbox.sh', repo: '/srv/hub/NocAgent', mount: '/srv/noc/mnt', nodePrefix: '/opt/node' };
  const h = await harness({ sandbox, sandboxUid: 0, sandboxGid: 0 });
  const ws = connect(h.port);
  const seen = frames(ws);
  const ready = await seen.until((f) => f.t === 'ready', 'ready');

  const spawn = h.ptys[0];
  assert.equal(spawn.command, sandbox.script, 'the wrapper is what runs');
  assert.equal(spawn.args[0], 'alice');
  assert.match(spawn.args[1], /\/pane\/alice$/, 'the wrapper is given the host directory to bind');
  assert.equal(spawn.args[2], '/srv/hub/NocAgent');
  assert.equal(spawn.args[3], 'fake-agent');
  assert.equal(ready.sandboxed, true);
  assert.equal(ready.workspace, '/srv/noc/mnt/repo', 'the agent sees the read-only checkout');
  assert.equal(ready.home, '/srv/noc/mnt/home');

  const env = spawn.options.env;
  assert.equal(env.HOME, '/srv/noc/mnt/home', 'a private home, reached through the namespace');
  assert.equal(env.TMPDIR, '/tmp', 'the private tmpfs, not the host /tmp');
  assert.equal(env.NOC_REPO_DIR, '/srv/noc/mnt/repo');
  assert.equal(env.PANE_WORK_DIR, '/srv/noc/mnt/home/work', 'the one writable place');
  assert.equal(env.PANE_SANDBOX_NODE, '/opt/node', 'the wrapper needs the host path of the runtime to bind');
  assert.equal(env.PATH.split(':')[0], '/srv/noc/mnt/node/bin', 'node resolves inside the namespace');
  for (const name of ['NOC_WRITE_ALLOWED_HOSTS', 'NOC_MCP_PASSPHRASE', 'HUB_SESSION_SECRET']) {
    assert.equal(env[name], undefined);
  }
  await h.close();
});

test('paneReadableFile tells whether the pane user can read a secret file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paneread-'));
  try {
    const secret = path.join(dir, 'secret.json');
    fs.writeFileSync(secret, 'x', { mode: 0o600 });
    fs.chownSync(dir, 0, 0);
    fs.chownSync(secret, 0, 0);
    fs.chmodSync(dir, 0o755);
    assert.equal(paneReadableFile(secret, 999, 995), false, '0600 root-owned is not the pane user\'s');
    fs.chmodSync(secret, 0o644);
    assert.equal(paneReadableFile(secret, 999, 995), true, '0644 is world-readable');
    fs.chmodSync(secret, 0o600);
    fs.chmodSync(dir, 0o700);
    assert.equal(paneReadableFile(secret, 999, 995), false, 'a 0700 parent blocks traversal even for a readable file');
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(secret, 0o640);
    fs.chownSync(secret, 0, 995);
    assert.equal(paneReadableFile(secret, 999, 995), true, 'group-readable by the pane group');
    assert.equal(paneReadableFile(path.join(dir, 'missing.json'), 999, 995), false, 'absent file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('teamFiles hands each pane a reachable copy of team OAuth secrets', async () => {
  const store = storeFixture();
  const teamDir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-oauth-'));
  const teamFile = path.join(teamDir, 'temp-ospf-oauth.json');
  fs.writeFileSync(teamFile, JSON.stringify({ refresh_token: 'team-refresh' }), { mode: 0o600 });
  fs.chownSync(teamFile, 0, 0);
  fs.chmodSync(teamDir, 0o755);
  const previous = process.env.TRACKER_OAUTH_FILE;
  const previousCal = process.env.CALENDAR_OAUTH_FILE;
  process.env.TRACKER_OAUTH_FILE = teamFile;
  delete process.env.CALENDAR_OAUTH_FILE;
  const h = await harness({
    roles: { alice: 'tech' }, orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE,
    sandboxUid: 999, sandboxGid: 995,
    teamFiles: async (handle, ctx) => teamSecretCopies(process.env, { dir: ctx.dir, visibleDir: ctx.visibleDir, sandboxUid: 999, sandboxGid: 995 }),
  });
  try {
    await frames(connect(h.port)).until((f) => f.t === 'ready', 'personal ready');
    const env = h.ptys[0].options.env;
    assert.ok(env.TRACKER_OAUTH_FILE, 'the pane names a reachable copy');
    assert.notEqual(env.TRACKER_OAUTH_FILE, teamFile);
    assert.equal(fs.existsSync(env.TRACKER_OAUTH_FILE), true);
    const st = fs.statSync(env.TRACKER_OAUTH_FILE);
    assert.equal(st.mode & 0o077, 0, 'owner-only');
    assert.equal(st.uid, 999, 'owned by the pane user');
    assert.equal(env.CALENDAR_OAUTH_FILE, undefined, 'an unset team var copies nothing');
    assert.equal(JSON.parse(fs.readFileSync(env.TRACKER_OAUTH_FILE, 'utf8')).refresh_token, 'team-refresh');
  } finally {
    await h.close();
    if (previous === undefined) delete process.env.TRACKER_OAUTH_FILE; else process.env.TRACKER_OAUTH_FILE = previous;
    if (previousCal === undefined) delete process.env.CALENDAR_OAUTH_FILE; else process.env.CALENDAR_OAUTH_FILE = previousCal;
    fs.rmSync(store.dir, { recursive: true, force: true });
    fs.rmSync(teamDir, { recursive: true, force: true });
  }
});

test('a personal Google file still wins over the team copy in a personal pane', async () => {
  const store = storeFixture();
  const teamDir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-oauth2-'));
  const teamFile = path.join(teamDir, 'google-oauth.json');
  fs.writeFileSync(teamFile, JSON.stringify({ refresh_token: 'team-refresh' }), { mode: 0o600 });
  fs.chownSync(teamFile, 0, 0);
  fs.chmodSync(teamDir, 0o755);
  const previous = process.env.TRACKER_OAUTH_FILE;
  process.env.TRACKER_OAUTH_FILE = teamFile;
  const h = await harness({
    roles: { alice: 'tech' }, orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE,
    sandboxUid: 999, sandboxGid: 995,
    teamFiles: async (handle, ctx) => teamSecretCopies(process.env, { dir: ctx.dir, visibleDir: ctx.visibleDir, sandboxUid: 999, sandboxGid: 995 }),
    memberFiles: async (handle, ctx) => {
      if (handle !== 'alice') return {};
      const file = path.join(ctx.dir, 'google-oauth.json');
      fs.writeFileSync(file, JSON.stringify({ refresh_token: 'alice-google-refresh' }), { mode: 0o600 });
      return {
        CALENDAR_OAUTH_FILE: path.join(ctx.visibleDir, 'google-oauth.json'),
        TRACKER_OAUTH_FILE: path.join(ctx.visibleDir, 'google-oauth.json'),
      };
    },
  });
  try {
    await frames(connect(h.port)).until((f) => f.t === 'ready', 'personal ready');
    const env = h.ptys[0].options.env;
    assert.equal(env.TRACKER_OAUTH_FILE, path.join(h.dir, 'pane', 'alice', 'home', '.noc', 'google-oauth.json'),
      'the personal connection replaces the team copy');
    assert.equal(JSON.parse(fs.readFileSync(env.TRACKER_OAUTH_FILE, 'utf8')).refresh_token, 'alice-google-refresh');
    assert.ok(fs.existsSync(path.join(h.dir, 'pane', 'alice', 'home', '.noc', 'team-oauth-tracker_oauth_file.json')),
      'the team copy was still made before the personal connection replaced it');
  } finally {
    await h.close();
    if (previous === undefined) delete process.env.TRACKER_OAUTH_FILE; else process.env.TRACKER_OAUTH_FILE = previous;
    fs.rmSync(store.dir, { recursive: true, force: true });
    fs.rmSync(teamDir, { recursive: true, force: true });
  }
});

test('the shared tab gets the team OAuth copy too', async () => {
  const store = storeFixture();
  const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-shared-team-'));
  const teamDir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-oauth3-'));
  const teamFile = path.join(teamDir, 'google-oauth.json');
  fs.writeFileSync(teamFile, JSON.stringify({ refresh_token: 'team-refresh' }), { mode: 0o600 });
  fs.chownSync(teamFile, 0, 0);
  fs.chmodSync(teamDir, 0o755);
  const agents = [
    { id: 'freebuff', label: 'freebuff', command: 'fake-agent', args: [] },
    { id: 'shared', label: 'NOC agent (shared)', command: 'fake-agent', args: [], home: sharedHome, shared: true },
  ];
  const previous = process.env.TRACKER_OAUTH_FILE;
  process.env.TRACKER_OAUTH_FILE = teamFile;
  const h = await harness({
    roles: { alice: 'tech' }, agents, orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE,
    sandboxUid: 999, sandboxGid: 995,
    teamFiles: async (handle, ctx) => teamSecretCopies(process.env, { dir: ctx.dir, visibleDir: ctx.visibleDir, sandboxUid: 999, sandboxGid: 995 }),
  });
  try {
    const shared = connect(h.port, { handle: 'alice', agent: 'shared' });
    await frames(shared).until((f) => f.t === 'ready', 'shared ready');
    const env = h.ptys[0].options.env;
    assert.ok(env.TRACKER_OAUTH_FILE, 'the shared tab reaches the team OAuth file');
    assert.notEqual(env.TRACKER_OAUTH_FILE, teamFile);
    assert.equal(fs.existsSync(env.TRACKER_OAUTH_FILE), true);
    const st = fs.statSync(env.TRACKER_OAUTH_FILE);
    assert.equal(st.uid, 999);
    assert.equal(JSON.parse(fs.readFileSync(env.TRACKER_OAUTH_FILE, 'utf8')).refresh_token, 'team-refresh');
  } finally {
    await h.close();
    if (previous === undefined) delete process.env.TRACKER_OAUTH_FILE; else process.env.TRACKER_OAUTH_FILE = previous;
    fs.rmSync(store.dir, { recursive: true, force: true });
    fs.rmSync(sharedHome, { recursive: true, force: true });
    fs.rmSync(teamDir, { recursive: true, force: true });
  }
});

test('a second opener of the shared tab keeps their own connections per session', async () => {
  const store = storeFixture();
  const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-driver2-'));
  const agents = [
    { id: 'freebuff', label: 'freebuff', command: 'fake-agent', args: [] },
    { id: 'shared', label: 'NOC agent (shared)', command: 'fake-agent', args: [], home: sharedHome, shared: true },
  ];
  const previous = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = 'team-sonar-token';
  const h = await harness({
    roles: { alice: 'tech', bob: 'tech' }, agents, orgContext: true, credentialsFile: store.file, passphrase: PASSPHRASE,
    memberEnv: async (handle) => (handle === 'alice'
      ? { SONAR_TOKEN: 'alice-personal-token', MYMATE_USER: 'alice@example.com', MYMATE_PASS: 'alice-mymate-pass', GOOGLE_REFRESH_TOKEN: 'alice-google-refresh' }
      : handle === 'bob' ? { SONAR_TOKEN: 'bob-personal-token' } : {}),
  });
  try {
    const aliceTab = connect(h.port, { handle: 'alice', agent: 'shared' });
    await frames(aliceTab).until((f) => f.t === 'ready', 'alice shared ready');
    assert.equal(h.ptys[0].options.env.SONAR_TOKEN, 'alice-personal-token');
    assert.equal(h.ptys[0].options.env.GOOGLE_REFRESH_TOKEN, undefined, 'a personal Google grant never crosses into the shared tab');
    const bobTab = connect(h.port, { handle: 'bob', agent: 'shared' });
    await frames(bobTab).until((f) => f.t === 'ready', 'bob shared ready');
    assert.equal(h.ptys[1].options.env.SONAR_TOKEN, 'bob-personal-token', 'bob drives his own session');
    assert.equal(h.ptys[1].options.env.MYMATE_USER, undefined, 'bob connected no MyMate login');
    const audit = fs.readFileSync(path.join(h.dir, 'pane_audit.jsonl'), 'utf8');
    assert.match(audit, /"handle":"alice"/, 'the audit names the driver of the shared tab');
    assert.match(audit, /"shared":true/);
  } finally {
    await h.close();
    if (previous === undefined) delete process.env.SONAR_TOKEN; else process.env.SONAR_TOKEN = previous;
    fs.rmSync(store.dir, { recursive: true, force: true });
    fs.rmSync(sharedHome, { recursive: true, force: true });
  }
});

test('teamSecretCopies clears stale private copies from the pane .noc', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-stale-'));
  const visible = path.join(dir, 'noc');
  fs.mkdirSync(visible, { recursive: true });
  fs.writeFileSync(path.join(visible, 'team-oauth-tracker_oauth_file.json'), 'old');
  fs.writeFileSync(path.join(visible, 'team-oauth-gone.json'), 'stale');
  const teamFile = path.join(dir, 'secret.json');
  fs.writeFileSync(teamFile, '{}', { mode: 0o600 });
  const previous = process.env.TRACKER_OAUTH_FILE;
  process.env.TRACKER_OAUTH_FILE = teamFile;
  try {
    const out = teamSecretCopies(process.env, { dir, visibleDir: visible, sandboxUid: 999, sandboxGid: 995 });
    assert.ok(out.TRACKER_OAUTH_FILE);
    assert.equal(fs.existsSync(path.join(visible, 'team-oauth-tracker_oauth_file.json')), true);
    assert.equal(fs.existsSync(path.join(visible, 'team-oauth-gone.json')), false, 'stale copy removed');
  } finally {
    if (previous === undefined) delete process.env.TRACKER_OAUTH_FILE; else process.env.TRACKER_OAUTH_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
