// Tests for scripts/proxmox_query.mjs against a local fake Proxmox API (loopback only, GET only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, 'proxmox_query.mjs');
const TOKEN_ID = 'noc-agent@pve!readonly';
const TOKEN_SECRET = 'fake-token-secret-for-tests';
const HQ_TOKEN_ID = 'noc-agent@pve!hq';
const HQ_TOKEN_SECRET = 'fake-token-secret-hq';

function fakeProxmox() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    const json = (code, data, extra = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data, ...extra }));
    };
    const auth = req.headers.authorization || '';
    const isToken = auth === `PVEAPIToken=${TOKEN_ID}=${TOKEN_SECRET}` || auth === `PVEAPIToken=${HQ_TOKEN_ID}=${HQ_TOKEN_SECRET}`;
    if (!isToken) return json(401, null, { message: 'authentication failure' });
    if (req.method !== 'GET') return json(405, null, { message: 'method not allowed' });
    if (req.url === '/api2/json/version') return json(200, { version: '9.2.2', release: '9.2', repoid: 'abc123' });
    if (req.url === '/api2/json/access/users?full=1') {
      return json(200, [
        { userid: 'root@pam', enable: 1, expire: 0, groups: [], tokens: [] },
        { userid: 'ethan@pve', enable: 1, expire: 0, groups: ['pve-admins'], tokens: [{ tokenid: 'agent', privsep: 1, expire: 0, comment: 'automation' }], email: 'hidden@example.net' },
        { userid: 'ethan@pam', enable: 1, expire: 0, groups: ['pve-admins'] },
      ]);
    }
    if (req.url === '/api2/json/access/groups') {
      return json(200, { 'pve-admins': { comment: 'PVE admins', users: 'ethan@pve,ethan@pam' } });
    }
    if (req.url === '/api2/json/access/roles') {
      return json(200, {
        PVEAuditor: { privs: 'Sys.Audit,VM.Audit,Datastore.Audit' },
        NodeShell: { privs: 'Sys.Console,Sys.Syslog' },
      });
    }
    if (req.url === '/api2/json/access/acl') {
      return json(200, [
        { path: '/', type: 'group', ugid: 'pve-admins', roleid: 'PVEAuditor', propagate: 1 },
        { path: '/nodes/pve1', type: 'user', ugid: 'ethan@pve', roleid: 'NodeShell', propagate: 1 },
        { path: '/', type: 'token', ugid: 'ethan@pve!agent', roleid: 'PVEAuditor', propagate: 1 },
        { path: '/vms/100', type: 'user', ugid: 'someone@pve', roleid: 'PVEAuditor', propagate: 1 },
      ]);
    }
    if (req.url === '/api2/json/access/permissions') {
      return json(200, { '/': { 'Sys.Audit': 1 }, '/nodes/pve1': { 'Sys.Console': 0 } });
    }
    if (req.url === '/api2/json/access/permissions?userid=ethan%40pve') {
      return json(200, {
        '/': { 'Sys.Audit': 1, 'VM.Audit': 1 },
        '/nodes/pve1': { 'Sys.Console': 1, 'Sys.Syslog': 0 },
      });
    }
    if (req.url === '/api2/json/access/domains') {
      return json(200, [
        { realm: 'pam', type: 'pam', comment: 'Linux PAM' },
        { realm: 'pve', type: 'pve', comment: 'Proxmox VE' },
      ]);
    }
    if (req.url === '/api2/json/cluster/status') {
      return json(200, [
        { type: 'cluster', name: 'example-cluster', quorate: 1 },
        { type: 'node', name: 'pve1', online: 1 },
      ]);
    }
    if (req.url === '/api2/json/cluster/resources?type=vm') {
      return json(200, [
        { id: 'lxc/101', type: 'lxc', node: 'pve1', vmid: 101, name: 'mymate', status: 'running', template: 0 },
        { id: 'qemu/100', type: 'qemu', node: 'pve1', vmid: 100, name: 'test-vm', status: 'stopped', template: 0 },
      ]);
    }
    return json(404, null, { message: 'no such endpoint' });
  });
  return { server, seen };
}

function runNode(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const t = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
  });
}

async function withFake(fn) {
  const { server, seen } = fakeProxmox();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxmox-q-'));
  const profile = path.join(dir, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    resources: {
      proxmox: { url: `http://127.0.0.1:${server.address().port}` },
      proxmox_hq: { url: `http://127.0.0.1:${server.address().port}`, kind: 'url' },
    },
  }));
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    NOC_PROFILE_FILE: profile,
    NOC_DOTENV: path.join(dir, 'absent.env'),
    PROXMOX_TOKEN_ID: TOKEN_ID,
    PROXMOX_TOKEN_SECRET: TOKEN_SECRET,
    PROXMOX_HQ_TOKEN_ID: HQ_TOKEN_ID,
    PROXMOX_HQ_TOKEN_SECRET: HQ_TOKEN_SECRET,
  };
  try {
    await fn({ env, run: (...args) => runNode(args, env), seen, dir });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('datacenters lists proxmox and proxmox_<name> without printing token values', async () => {
  await withFake(async ({ run }) => {
    const r = await run('datacenters');
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.datacenters.map((d) => d.resource), ['proxmox', 'proxmox_hq']);
    assert.ok(out.datacenters.every((d) => d.registered && d.token_id_set && d.token_secret_set));
    assert.ok(!r.stdout.includes(TOKEN_SECRET) && !r.stdout.includes(HQ_TOKEN_SECRET));
  });
});

test('version uses the PVE token header and is a GET', async () => {
  await withFake(async ({ run, seen }) => {
    const r = await run('version');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { datacenter: 'proxmox', version: '9.2.2', release: '9.2' });
    const call = seen.find((s) => s.url === '/api2/json/version');
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.authorization, `PVEAPIToken=${TOKEN_ID}=${TOKEN_SECRET}`);
    assert.ok(seen.every((s) => s.method === 'GET'));
  });
});

test('a second datacenter uses its own token env pair', async () => {
  await withFake(async ({ run, seen }) => {
    const r = await run('version', '--dc', 'proxmox_hq');
    assert.equal(r.status, 0, r.stderr);
    const call = seen.find((s) => s.url === '/api2/json/version');
    assert.equal(call.headers.authorization, `PVEAPIToken=${HQ_TOKEN_ID}=${HQ_TOKEN_SECRET}`);
  });
});

test('user combines profile, groups, ACLs, roles and effective permissions for parity', async () => {
  await withFake(async ({ run }) => {
    const r = await run('user', 'ethan@pve');
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.userid, 'ethan@pve');
    assert.equal(out.user.userid, 'ethan@pve');
    assert.equal(out.user.email, undefined);
    assert.deepEqual(out.groups, ['pve-admins']);
    assert.deepEqual(out.direct_acls.map((a) => [a.path, a.roleid]), [['/nodes/pve1', 'NodeShell']]);
    assert.deepEqual(out.group_acls.map((a) => [a.type, a.ugid, a.roleid]), [['group', 'pve-admins', 'PVEAuditor']]);
    assert.deepEqual(out.token_acls.map((a) => a.ugid), ['ethan@pve!agent']);
    assert.deepEqual(out.roles.NodeShell, ['Sys.Console', 'Sys.Syslog']);
    assert.deepEqual(out.roles.PVEAuditor, ['Datastore.Audit', 'Sys.Audit', 'VM.Audit']);
    const nodePath = out.effective_permissions.paths.find((p) => p.path === '/nodes/pve1');
    assert.deepEqual(nodePath.privileges, ['Sys.Console', 'Sys.Syslog']);
    assert.deepEqual(nodePath.not_propagated, ['Sys.Syslog']);
    assert.match(out.caution, /shell/i);
    assert.ok(!r.stdout.includes(TOKEN_SECRET));
  });
});

test('users, roles, acl, domains, status and guests return compact read-only summaries', async () => {
  await withFake(async ({ run }) => {
    const users = JSON.parse((await run('users')).stdout);
    assert.ok(users.users.some((u) => u.userid === 'ethan@pam'));
    assert.equal(users.users.find((u) => u.userid === 'ethan@pve').tokens[0].privsep, true);
    const roles = JSON.parse((await run('roles')).stdout);
    assert.equal(roles.roles.find((r) => r.role === 'NodeShell').privileges.length, 2);
    const acl = JSON.parse((await run('acl')).stdout);
    assert.equal(acl.total, 4);
    const domains = JSON.parse((await run('domains')).stdout);
    assert.deepEqual(domains.realms.map((r) => r.realm), ['pam', 'pve']);
    const status = JSON.parse((await run('status')).stdout);
    assert.equal(status.status.find((s) => s.type === 'cluster').quorate, true);
    const guests = JSON.parse((await run('guests')).stdout);
    assert.deepEqual(guests.guests.map((g) => g.vmid), [100, 101]);
  });
});

test('permissions reports the token effective scope and flags an empty read', async () => {
  await withFake(async ({ run }) => {
    const self = JSON.parse((await run('permissions')).stdout);
    assert.equal(self.userid, 'self');
    assert.equal(self.total_paths, 2);
    assert.deepEqual(self.paths.find((p) => p.path === '/').privileges, ['Sys.Audit']);
    const other = JSON.parse((await run('permissions', 'ethan@pve')).stdout);
    assert.equal(other.userid, 'ethan@pve');
    assert.match((await run('permissions', 'bad')).stderr, /userid/);
  });
});

test('missing token, bad input and an HTTP error exit 1 without leaking the secret', async () => {
  await withFake(async ({ run, env }) => {
    const missing = await runNode(['version'], { ...env, PROXMOX_TOKEN_SECRET: '' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /PROXMOX_TOKEN_SECRET/);
    assert.match((await run('user', 'not-a-user')).stderr, /userid/);
    assert.match((await run('version', '--dc', 'bad name')).stderr, /--dc/);
    const bad = await runNode(['version'], { ...env, PROXMOX_TOKEN_SECRET: 'wrong-secret-value' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /HTTP 401/);
    assert.ok(!bad.stderr.includes('wrong-secret-value'));
  });
});
