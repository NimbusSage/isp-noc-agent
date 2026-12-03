/**
 * Broker tokens: bearer credentials that identify one person to the hub.
 *
 * The plaintext exists exactly once, on the machine that ran
 * `python3 scripts/team.py token issue`. The broker only ever sees
 * `<state>/tokens.json`, which holds a SHA-256 of each token, mode 0600:
 *
 *   {"version": 1,
 *    "tokens": [{"id": "<12 hex>", "handle": "<handle>", "sha256": "<64 hex>",
 *                "created_at": "<ISO>", "expires_at": "<ISO>",
 *                "label": "<machine>", "revoked_at": null}]}
 *
 * Token format is `noc_<id>_<secret>` so verification is one lookup plus a
 * constant-time compare, not a scan-and-compare of every record. A stolen file
 * yields no usable token; the file is read on every request, so revoking a
 * token takes effect immediately and no restart is needed.
 *
 * The role is NOT stored here: it comes from the roster (`broker/roster.ts`).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { readJsonFile, stateDir } from './state.js';

const TOKEN_PREFIX = 'noc_';
const ID_RE = /^[0-9a-f]{12}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{20,128}$/;

export interface TokenRecord {
  id: string;
  handle: string;
  sha256: string;
  created_at: string;
  expires_at: string;
  label?: string;
  revoked_at?: string | null;
}

export interface TokenFile {
  version: 1;
  tokens: TokenRecord[];
}

export function tokensPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), 'tokens.json');
}

export function loadTokenFile(path: string): TokenFile {
  const data = readJsonFile<Partial<TokenFile>>(path);
  if (data === null) return { version: 1, tokens: [] };
  if (data.version !== 1 || !Array.isArray(data.tokens)) {
    throw new Error(`${path} must be {"version": 1, "tokens": [...]}`);
  }
  for (const record of data.tokens) {
    if (!record || !ID_RE.test(record.id ?? '') || typeof record.handle !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256 ?? '')) {
      throw new Error(`${path} has a malformed token record`);
    }
  }
  return { version: 1, tokens: data.tokens };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf-8').digest('hex');
}

/** Test/support helper; the real issuer is `python3 scripts/team.py token issue`. */
export function createTokenRecord(handle: string, opts: { ttlDays?: number; label?: string; now?: Date } = {}): { token: string; record: TokenRecord } {
  const id = randomBytes(6).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const token = `${TOKEN_PREFIX}${id}_${secret}`;
  const now = opts.now ?? new Date();
  const expires = new Date(now.getTime() + (opts.ttlDays ?? 30) * 86400_000);
  return {
    token,
    record: {
      id,
      handle: handle.trim().toLowerCase(),
      sha256: hashToken(token),
      created_at: now.toISOString(),
      expires_at: expires.toISOString(),
      label: opts.label ?? '',
      revoked_at: null,
    },
  };
}

export interface VerifyResult {
  ok: boolean;
  record?: TokenRecord;
  reason?: string;
}

/**
 * Verify a presented token against the file. The compare is on fixed-length
 * hex digests through timingSafeEqual, so neither the id nor the secret leaks
 * through timing.
 */
export function verifyToken(presented: string, file: TokenFile, now: Date = new Date()): VerifyResult {
  const trimmed = (presented ?? '').trim();
  if (!trimmed.startsWith(TOKEN_PREFIX)) return { ok: false, reason: 'malformed token' };
  const rest = trimmed.slice(TOKEN_PREFIX.length);
  const underscore = rest.indexOf('_');
  if (underscore < 0) return { ok: false, reason: 'malformed token' };
  const id = rest.slice(0, underscore);
  const secretPart = rest.slice(underscore + 1);
  if (!ID_RE.test(id) || !SECRET_RE.test(secretPart)) return { ok: false, reason: 'malformed token' };

  const record = file.tokens.find((t) => t.id === id);
  if (!record) return { ok: false, reason: 'unknown token' };
  if (record.revoked_at) return { ok: false, reason: 'revoked token' };
  const expires = Date.parse(record.expires_at);
  if (!Number.isFinite(expires) || expires <= now.getTime()) return { ok: false, reason: 'expired token' };

  const expected = Buffer.from(record.sha256, 'hex');
  const actual = Buffer.from(hashToken(trimmed), 'hex');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { ok: false, reason: 'unknown token' };
  return { ok: true, record };
}

export function revokeTokenRecord(file: TokenFile, id: string, now: Date = new Date()): boolean {
  const record = file.tokens.find((t) => t.id === id);
  if (!record || record.revoked_at) return false;
  record.revoked_at = now.toISOString();
  return true;
}
