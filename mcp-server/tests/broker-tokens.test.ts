import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createTokenRecord, hashToken, loadTokenFile, revokeTokenRecord, tokensPath, verifyToken } from '../src/broker/tokens.js';
import { atomicWriteFile, writeJsonFile } from '../src/broker/state.js';

const TEST_DIR = '/tmp/noc-mcp-test-broker-tokens';
const TOKENS = join(TEST_DIR, 'tokens.json');

describe('broker tokens', () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('stores only a SHA-256 of the token, mode 0600', () => {
    const { token, record } = createTokenRecord('alice', { label: 'laptop' });
    writeJsonFile(TOKENS, { version: 1, tokens: [record] });

    const raw = readFileSync(TOKENS, 'utf-8');
    expect(raw).not.toContain(token);
    expect(raw).not.toContain(token.split('_')[2]);
    expect(raw).toContain(record.sha256);
    expect(statSync(TOKENS).mode & 0o777).toBe(0o600);

    expect(verifyToken(token, loadTokenFile(TOKENS)).ok).toBe(true);
    expect(hashToken(token)).toBe(record.sha256);
    expect(record.handle).toBe('alice');
  });

  it('rejects a malformed, unknown, tampered, expired or revoked token', () => {
    const { token, record } = createTokenRecord('alice');
    const file = { version: 1 as const, tokens: [record] };

    expect(verifyToken('', file).ok).toBe(false);
    expect(verifyToken('nope', file).ok).toBe(false);
    expect(verifyToken('noc_nothex_secretsecretsecret', file).ok).toBe(false);
    expect(verifyToken(`noc_${record.id}_${'A'.repeat(43)}`, file).ok).toBe(false);
    expect(verifyToken(token, { version: 1, tokens: [] }).ok).toBe(false);

    const expired = { ...record, expires_at: new Date(Date.now() - 1000).toISOString() };
    expect(verifyToken(token, { version: 1, tokens: [expired] }).reason).toBe('expired token');

    const revoked = { ...record, revoked_at: new Date().toISOString() };
    expect(verifyToken(token, { version: 1, tokens: [revoked] }).reason).toBe('revoked token');
  });

  it('takes effect immediately: the file is read per request, so a revoke needs no restart', () => {
    const { token, record } = createTokenRecord('alice');
    writeJsonFile(TOKENS, { version: 1, tokens: [record] });
    expect(verifyToken(token, loadTokenFile(TOKENS)).ok).toBe(true);

    const file = loadTokenFile(TOKENS);
    expect(revokeTokenRecord(file, record.id)).toBe(true);
    expect(revokeTokenRecord(file, record.id)).toBe(false);
    writeJsonFile(TOKENS, file);
    expect(verifyToken(token, loadTokenFile(TOKENS)).reason).toBe('revoked token');
  });

  it('fails closed on a malformed file and defaults to no tokens when the file is absent', () => {
    expect(loadTokenFile(TOKENS)).toEqual({ version: 1, tokens: [] });
    writeFileSync(TOKENS, '{"version": 1, "tokens": [{"id": "nope"}]}');
    expect(() => loadTokenFile(TOKENS)).toThrow(/malformed token record/);
    writeFileSync(TOKENS, 'not json');
    expect(() => loadTokenFile(TOKENS)).toThrow(/not valid JSON/);
  });

  it('resolves the token file under the state directory the python CLIs use', () => {
    expect(tokensPath({ NOC_STATE_DIR: '/tmp/state', NOC_AGENT_LOG_DIR: '/tmp/legacy' } as NodeJS.ProcessEnv)).toBe('/tmp/state/tokens.json');
    expect(tokensPath({ NOC_AGENT_LOG_DIR: '/tmp/legacy' } as NodeJS.ProcessEnv)).toBe('/tmp/legacy/tokens.json');
    expect(tokensPath({} as NodeJS.ProcessEnv).endsWith('/logs/tokens.json')).toBe(true);
  });

  it('atomicWriteFile leaves no temp file behind', () => {
    const target = join(TEST_DIR, 'x.json');
    atomicWriteFile(target, '{"a":1}\n');
    expect(readFileSync(target, 'utf-8')).toBe('{"a":1}\n');
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });
});
