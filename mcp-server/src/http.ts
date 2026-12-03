#!/usr/bin/env node
/**
 * NOC credential broker: the MCP server, over the network, for the whole team.
 *
 *   node mcp-server/dist/http.js
 *
 * One process, one listener per transport:
 *
 *   * a Unix socket (default `<state dir>/broker.sock`) for the web tier on the
 *     same box — no port, no TLS, filesystem permissions decide who may connect;
 *   * an optional TLS listener (`NOC_BROKER_BIND` + `NOC_BROKER_TLS_PORT`) for
 *     laptops, using the certificate `scripts/hub_tls.py` already renews.
 *
 * There is no plaintext network listener: a TLS port without a certificate and
 * key refuses to start. Nothing is proxied through a third party.
 *
 * The tool implementation is the existing `NocMcpServer` — the same
 * `getToolDefinitions()`, the same `toolSchemas`, the same `handleToolCall()`.
 * The broker adds exactly three things in front of it: who is calling (a token
 * from `<state dir>/tokens.json`, hashes only), what their role may call
 * (`broker/policy.ts`, resolved from the roster on every request), and the
 * per-request caller context that stamps the audit log and filters personal
 * credential pools.
 *
 * Stateless sessions: each request gets a fresh transport bound to the same
 * shared NocMcpServer, so there is no per-user server state to leak between
 * people and no session table to keep.
 *
 * Exit codes: 0 clean shutdown, 2 usage/configuration error, 1 fatal error.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { NocMcpServer } from './server.js';
import { ensureRepoEnv } from './config/repo-env.js';
import { ServerConfigSchema, type ServerConfig } from './config/schema.js';
import { registerTools } from './register-tools.js';
import { loadTokenFile, tokensPath, verifyToken, type TokenRecord } from './broker/tokens.js';
import { resolveRole } from './broker/roster.js';
import { runAs, type CallerRole } from './broker/context.js';
import { toolAllowed } from './broker/policy.js';
import { stateDir } from './broker/state.js';

const SERVICE = 'noc-broker';
const MAX_BODY_BYTES = 1024 * 1024;

export interface BrokerOptions {
  /** Unix socket path; undefined disables that listener. */
  socketPath?: string;
  /** TLS listener; both must be set for it to start. */
  bind?: string;
  tlsPort?: number;
  tlsCert?: string;
  tlsKey?: string;
  /** Token file; defaults to `<state dir>/tokens.json`. */
  tokenFile?: string;
  /** Server config for NocMcpServer. Defaults to `config/server.json`, else defaults. */
  serverConfig?: ServerConfig;
  /** Set in tests to silence startup lines. */
  quiet?: boolean;
}

export interface AuthOutcome {
  ok: boolean;
  status?: number;
  error?: string;
  record?: TokenRecord;
  role?: CallerRole;
}

function log(message: string, extra: Record<string, unknown> = {}): void {
  const parts = Object.entries(extra).map(([k, v]) => `${k}=${String(v)}`);
  console.error(`[${SERVICE}] ${message}${parts.length ? ' ' + parts.join(' ') : ''}`);
}

/** No roster: nothing is restricted (single-person install). Unknown member: read only. */
export function effectiveRole(resolved: ReturnType<typeof resolveRole>): CallerRole | null {
  switch (resolved.role) {
    case 'lead':
    case 'tech':
    case 'viewer':
      return resolved.role;
    case 'unmanaged':
      return 'lead';
    case 'unknown':
      return 'viewer';
    default:
      return null;
  }
}

export function authenticate(header: string | undefined, tokenFile: string, now: Date = new Date()): AuthOutcome {
  const match = /^Bearer\s+(\S+)\s*$/i.exec((header ?? '').trim());
  if (!match) return { ok: false, status: 401, error: 'missing bearer token' };

  let file;
  try {
    file = loadTokenFile(tokenFile);
  } catch (error) {
    log('token file unreadable', { error: (error as Error).message });
    return { ok: false, status: 503, error: 'broker tokens are not configured' };
  }

  const verified = verifyToken(match[1], file, now);
  if (!verified.ok || !verified.record) return { ok: false, status: 401, error: 'unauthorized' };

  const resolved = resolveRole(verified.record.handle);
  const role = effectiveRole(resolved);
  if (!role) return { ok: false, status: 403, error: resolved.problem ?? 'member is disabled' };
  return { ok: true, record: verified.record, role };
}

function reject(res: ServerResponse, status: number, error: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error }));
}

/**
 * Buffer the POST body ourselves: it caps what the SDK will read, and it is the
 * only place a tool NAME can be seen before the SDK validates its arguments.
 */
async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<{ ok: true; body: unknown } | { ok: false }> {
  if (req.method !== 'POST') return { ok: true, body: undefined };
  const declared = Number.parseInt(req.headers['content-length'] ?? '0', 10);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    reject(res, 413, 'Payload too large');
    return { ok: false };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Buffer);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      reject(res, 413, 'Payload too large');
      return { ok: false };
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf-8');
  if (!text.trim()) return { ok: true, body: undefined };
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    reject(res, 400, 'Invalid request body');
    return { ok: false };
  }
}

/**
 * Role gate at the transport: a `tools/call` for a tool this role may not use
 * is answered with a tool result, before any argument validation or dispatch.
 * Returns the response body to send, or null to continue.
 */
export function gateToolCalls(body: unknown, role: CallerRole): unknown | null {
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const msg = message as { method?: unknown; params?: unknown; id?: unknown };
    if (msg.method !== 'tools/call') continue;
    const name = (msg.params as { name?: unknown } | undefined)?.name;
    if (typeof name !== 'string') continue;
    const gate = toolAllowed(role, name);
    if (gate.ok) continue;
    return {
      jsonrpc: '2.0',
      id: msg.id ?? null,
      result: { content: [{ type: 'text', text: `Blocked: ${gate.reason}` }], isError: true },
    };
  }
  return null;
}

/**
 * Build the request handler. Exported so tests can exercise auth, the role gate
 * and the MCP handshake without opening a socket.
 */
export function createBrokerHandler(options: BrokerOptions = {}) {
  const tokenFile = options.tokenFile ?? tokensPath();
  const nocServer = new NocMcpServer(options.serverConfig ?? loadServerConfig());

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');

    const url = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && (url === '/health' || url === '/healthz')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: SERVICE, timestamp: new Date().toISOString() }));
      return;
    }
    if (url !== '/mcp' && !url.startsWith('/mcp/')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    if (req.method !== 'POST' && req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json', allow: 'POST, GET' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const auth = authenticate(req.headers.authorization, tokenFile);
    if (!auth.ok || !auth.record || !auth.role) {
      res.writeHead(auth.status ?? 401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: auth.error ?? 'Unauthorized' }));
      return;
    }

    const context = { handle: auth.record.handle, role: auth.role, via: 'broker-http' as const, tokenId: auth.record.id };

    await runAs(context, async () => {
      const parsed = await readJsonBody(req, res);
      if (!parsed.ok) return;

      const blocked = gateToolCalls(parsed.body, auth.role!);
      if (blocked) {
        const named = (parsed.body as { params?: { name?: string } }).params?.name ?? 'unknown';
        nocServer.noteBlockedCall(named, { handle: context.handle, role: context.role });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(blocked));
        return;
      }

      const mcpServer = new McpServer({ name: 'noc-network-troubleshooter', version: '0.1.0' });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { void transport.close(); void mcpServer.close(); });
      try {
        registerTools(mcpServer, nocServer);
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsed.body);
      } catch (error) {
        log('request failed', { handle: context.handle, error: (error as Error).message });
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal error' }));
        }
      }
    });
  };
}

function loadServerConfig(): ServerConfig {
  const path = process.env.NOC_MCP_CONFIG ?? resolve(process.cwd(), 'config', 'server.json');
  try {
    return ServerConfigSchema.parse(JSON.parse(readFileSync(path, 'utf-8')));
  } catch {
    return ServerConfigSchema.parse({});
  }
}

function positiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} must be a port number`);
  return value;
}

export async function startBroker(options: BrokerOptions = {}): Promise<{ close: () => Promise<void>; socketPath?: string; tlsPort?: number }> {
  const handler = createBrokerHandler(options);
  const servers: Server[] = [];
  let socketPath = options.socketPath;

  if (socketPath) {
    if (existsSync(socketPath)) unlinkSync(socketPath); // a stale socket from a killed process
    const server = createHttpServer((req, res) => { void handler(req, res); });
    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.removeListener('error', reject); resolvePromise(); });
    });
    chmodSync(socketPath, 0o660);
    servers.push(server);
  }

  if (options.tlsPort) {
    if (!options.tlsCert || !options.tlsKey) throw new Error('NOC_BROKER_TLS_PORT needs NOC_BROKER_TLS_CERT and NOC_BROKER_TLS_KEY');
    const server = createHttpsServer({ cert: readFileSync(options.tlsCert), key: readFileSync(options.tlsKey) }, (req, res) => { void handler(req, res); });
    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(options.tlsPort!, options.bind ?? '127.0.0.1', () => { server.removeListener('error', reject); resolvePromise(); });
    });
    servers.push(server);
  }

  if (servers.length === 0) throw new Error('nothing to listen on: set NOC_BROKER_SOCKET or NOC_BROKER_TLS_PORT');

  return {
    socketPath,
    tlsPort: options.tlsPort,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise<void>((done) => s.close(() => done()))));
      if (socketPath && existsSync(socketPath)) {
        try { unlinkSync(socketPath); } catch { /* best effort */ }
      }
    },
  };
}

async function main(): Promise<void> {
  const repoEnv = ensureRepoEnv();
  if (repoEnv.path) console.error(`[${SERVICE}] repo .env fallback: filled ${repoEnv.filled} var(s) from ${repoEnv.path}`);

  const socketRaw = process.env.NOC_BROKER_SOCKET;
  const tlsPort = positiveInt(process.env.NOC_BROKER_TLS_PORT, 'NOC_BROKER_TLS_PORT');
  const socketPath = socketRaw === 'off' ? undefined : (socketRaw?.trim() || resolve(stateDir(), 'broker.sock'));

  const broker = await startBroker({
    socketPath,
    tlsPort,
    bind: process.env.NOC_BROKER_BIND?.trim() || '127.0.0.1',
    tlsCert: process.env.NOC_BROKER_TLS_CERT?.trim() || undefined,
    tlsKey: process.env.NOC_BROKER_TLS_KEY?.trim() || undefined,
  });

  log('listening', { socket: broker.socketPath ?? '-', tls_port: broker.tlsPort ?? '-' });
  console.error(`[${SERVICE}] tokens: ${tokensPath()} (hashes only)`);

  const shutdown = (signal: string) => {
    log('shutting down', { signal });
    void broker.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const invokedDirectly = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[${SERVICE}] fatal: ${(error as Error).message}`);
    process.exit(2);
  });
}
