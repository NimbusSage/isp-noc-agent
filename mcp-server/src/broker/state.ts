/**
 * Broker state files: one directory, atomic writes, mode 0600.
 *
 * The broker and the python CLIs (`scripts/team.py token`, `scripts/claims.py`)
 * read and write the same files, so this module mirrors `scripts/noc_config.py`
 * exactly: NOC_STATE_DIR, else NOC_AGENT_LOG_DIR (the webhook server's legacy
 * spelling), else `<repo>/logs`. Nothing here is a secret in the clear: tokens
 * are stored as SHA-256 hashes (broker/tokens.ts).
 *
 * Writes are temp-file + fsync + rename in the SAME directory, so a reader sees
 * the old or the new file, never a torn one. The temp file is created 0600
 * before anything is written, so a hash is never world-readable even briefly.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repo root, from either src/broker/ (tsx) or dist/broker/ (built). */
export function repoRoot(): string {
  return fileURLToPath(new URL('../../../', import.meta.url));
}

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.NOC_STATE_DIR ?? '').trim();
  if (explicit) return explicit;
  const legacy = (env.NOC_AGENT_LOG_DIR ?? '').trim();
  if (legacy) return legacy;
  return join(repoRoot(), 'logs');
}

export function statePath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), name);
}

/** null when the file does not exist; throws when it exists but is not readable JSON. */
export function readJsonFile<T>(path: string): T | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
}

export function atomicWriteFile(path: string, data: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', mode);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
}

export function writeJsonFile(path: string, value: unknown): void {
  atomicWriteFile(path, JSON.stringify(value, null, 2) + '\n');
}
