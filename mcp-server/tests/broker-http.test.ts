import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { authenticate, createBrokerHandler } from '../src/http.js';
import { createTokenRecord } from '../src/broker/tokens.js';
import { writeJsonFile } from '../src/broker/state.js';
import { ServerConfigSchema } from '../src/config/schema.js';

const TEST_DIR = '/tmp/noc-mcp-test-broker-http';
const TOKENS = join(TEST_DIR, 'tokens.json');
const PACK = join(TEST_DIR, 'site-pack');
const PREVIOUS_PACK = process.env.NOC_SITE_PACK_DIR;

function rpcPayload(text: string): any {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const data = trimmed
    .split('\n\n')
    .map((event) => event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n'))
    .filter(Boolean);
  return JSON.parse(data[data.length - 1]);
}

async function call(base: string, token: string | null, body: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? rpcPayload(text) : null };
}

describe('broker authentication', () => {
  let viewerToken = '';
  let viewerId = '';
  let leadToken = '';

  beforeEach(() => {
    mkdirSync(PACK, { recursive: true });
    process.env.NOC_SITE_PACK_DIR = PACK;
    const viewer = createTokenRecord('alice');
    const lead = createTokenRecord('root');
    viewerToken = viewer.token;
    viewerId = viewer.record.id;
    leadToken = lead.token;
    writeJsonFile(TOKENS, { version: 1, tokens: [viewer.record, lead.record] });
    writeFileSync(join(PACK, 'team.json'), JSON.stringify({
      version: 1,
      members: {
        alice: { name: 'Alice', role: 'viewer', active: true },
        root: { name: 'Root', role: 'lead', active: true },
        gone: { name: 'Gone', role: 'tech', active: false },
      },
      pools: {},
    }));
  });

  afterEach(() => {
    if (PREVIOUS_PACK === undefined) delete process.env.NOC_SITE_PACK_DIR;
    else process.env.NOC_SITE_PACK_DIR = PREVIOUS_PACK;
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('requires a bearer token and resolves the role from the roster', () => {
    expect(authenticate(undefined, TOKENS)).toMatchObject({ ok: false, status: 401 });
    expect(authenticate('Basic abc', TOKENS)).toMatchObject({ ok: false, status: 401 });
    expect(authenticate(`Bearer noc_${viewerId}_${'A'.repeat(43)}`, TOKENS)).toMatchObject({ ok: false, status: 401 });
    expect(authenticate(`Bearer ${viewerToken}`, TOKENS)).toMatchObject({ ok: true, role: 'viewer' });
    expect(authenticate(`Bearer ${leadToken}`, TOKENS)).toMatchObject({ ok: true, role: 'lead' });
  });

  it('refuses a disabled member and fails closed without a token file', () => {
    const disabled = createTokenRecord('gone');
    writeJsonFile(TOKENS, { version: 1, tokens: [disabled.record] });
    expect(authenticate(`Bearer ${disabled.token}`, TOKENS)).toMatchObject({ ok: false, status: 403 });
    // No token file at all: no token can be valid, so the answer is the same 401.
    rmSync(TOKENS);
    expect(authenticate(`Bearer ${disabled.token}`, TOKENS)).toMatchObject({ ok: false, status: 401 });
    // An unreadable file is a configuration problem and says so.
    writeFileSync(TOKENS, 'not json');
    expect(authenticate(`Bearer ${disabled.token}`, TOKENS)).toMatchObject({ ok: false, status: 503 });
  });
});

describe('broker over HTTP', () => {
  let server: Server;
  let base = '';
  let viewerToken = '';
  let leadToken = '';

  beforeEach(async () => {
    mkdirSync(PACK, { recursive: true });
    process.env.NOC_SITE_PACK_DIR = PACK;
    const viewer = createTokenRecord('alice');
    const lead = createTokenRecord('root');
    viewerToken = viewer.token;
    leadToken = lead.token;
    writeJsonFile(TOKENS, { version: 1, tokens: [viewer.record, lead.record] });
    writeFileSync(join(PACK, 'team.json'), JSON.stringify({
      version: 1,
      members: {
        alice: { name: 'Alice', role: 'viewer', active: true },
        root: { name: 'Root', role: 'lead', active: true },
      },
      pools: {},
    }));

    const handler = createBrokerHandler({
      tokenFile: TOKENS,
      serverConfig: ServerConfigSchema.parse({
        auditLog: { path: join(TEST_DIR, 'audit.log') },
        credentialStore: { path: join(TEST_DIR, 'credentials.enc') },
      }),
      quiet: true,
    });
    server = createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (PREVIOUS_PACK === undefined) delete process.env.NOC_SITE_PACK_DIR;
    else process.env.NOC_SITE_PACK_DIR = PREVIOUS_PACK;
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('answers health without a token and 404 for anything else', async () => {
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect((await health.json()).service).toBe('noc-broker');
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(401);
  });

  it('completes the MCP handshake and lists tools', async () => {
    const init = await call(base, viewerToken, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe('noc-network-troubleshooter');

    const list = await call(base, viewerToken, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const names = list.json.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain('run-script');
    expect(names).toContain('run-diagnostics');
  });

  it('blocks a write tool for a viewer and lets a lead reach the tool gates', async () => {
    const denied = await call(base, viewerToken, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'routeros-write', arguments: {} },
    });
    expect(denied.json.result.isError).toBe(true);
    expect(denied.json.result.content[0].text).toMatch(/role may not call routeros-write/);

    const allowed = await call(base, leadToken, {
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'routeros-write', arguments: {} },
    });
    expect(allowed.json.result.isError).toBe(true);
    expect(allowed.json.result.content[0].text).not.toMatch(/role may not call/);
    expect(allowed.json.result.content[0].text).toMatch(/validation error/i);
  });

  it('runs only an allowlisted script, and only above its minimum role', async () => {
    const unknown = await call(base, leadToken, {
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'run-script', arguments: { name: 'definitely-not-a-script' } },
    });
    expect(unknown.json.result.isError).toBe(true);
    expect(unknown.json.result.content[0].text).toMatch(/Unknown script/);

    const viewerTried = await call(base, viewerToken, {
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'run-script', arguments: { name: 'path-analyzer', args: { tower: '10.0.0.1' } } },
    });
    expect(viewerTried.json.result.isError).toBe(true);
    expect(viewerTried.json.result.content[0].text).toMatch(/may not run path-analyzer/);
  });
});
