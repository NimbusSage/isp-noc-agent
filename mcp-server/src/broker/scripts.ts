/**
 * `run-script`: run one allowlisted repo script on the hub.
 *
 * This exists so a tech's agent never needs a device credential. The scripts
 * below read the encrypted store themselves, talk to devices through the gated
 * MCP tools, and print already-redacted JSON. The agent sends a script NAME and
 * a few typed arguments; it cannot send a command, a path, an environment
 * value or a flag that is not in the manifest.
 *
 * Rules that keep it from becoming a shell:
 *   * the manifest is a fixed file in the repo, not writable by the broker;
 *   * argv comes only from the manifest (`argv`) plus validated argument values;
 *   * values are checked against an allowlist type before they are ever
 *     appended (`ipv4`, `int`, `number`, `enum`, `string`), and a `string` may
 *     not start with `-`;
 *   * execution is `execFile` with no shell, a working directory of the repo
 *     root, a timeout, and a byte cap on output;
 *   * the manifest entry names the minimum role, and a caller below it is
 *     refused before anything starts.
 */
import { execFile, type ExecFileException } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve } from 'node:path';
import { repoRoot } from './state.js';
import { meetsRole } from './policy.js';
import type { Role } from './roster.js';

export type ArgType = 'string' | 'ipv4' | 'int' | 'number' | 'enum' | 'bool';

export interface ArgSpec {
  flag: string;
  type: ArgType;
  required?: boolean;
  maxLength?: number;
  min?: number;
  max?: number;
  values?: string[];
  help?: string;
}

export interface ScriptSpec {
  name: string;
  description: string;
  argv: string[];
  min_role: Role;
  timeout_seconds?: number;
  max_output_bytes?: number;
  args?: Record<string, ArgSpec>;
}

export interface ScriptManifest {
  version: 1;
  scripts: ScriptSpec[];
}

const DEFAULT_TIMEOUT_S = 300;
const DEFAULT_MAX_OUTPUT = 200_000;
const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
const FLAG_RE = /^--[a-z][a-z0-9-]{0,63}$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const INT_RE = /^-?\d{1,9}$/;
const NUM_RE = /^-?\d{1,9}(?:\.\d{1,6})?$/;
const STRING_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._,:@/+-]*$/;

export function manifestPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.NOC_BROKER_SCRIPTS_MANIFEST ?? '').trim();
  return override ? resolve(repoRoot(), override) : join(repoRoot(), 'scripts', 'broker_scripts.json');
}

export function loadManifest(path: string): ScriptManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (error) {
    throw new Error(`cannot read script manifest ${path}: ${(error as Error).message}`);
  }
  const manifest = parsed as Partial<ScriptManifest> | null;
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.scripts)) {
    throw new Error(`${path} must be {"version": 1, "scripts": [...]}`);
  }
  for (const spec of manifest.scripts) {
    if (!spec || !NAME_RE.test(spec.name ?? '')) throw new Error(`${path}: script name ${JSON.stringify(spec?.name)} is invalid`);
    if (!Array.isArray(spec.argv) || spec.argv.length === 0) throw new Error(`${path}: ${spec.name} needs argv`);
    if (!(spec.min_role === 'viewer' || spec.min_role === 'tech' || spec.min_role === 'lead')) {
      throw new Error(`${path}: ${spec.name} min_role must be viewer, tech or lead`);
    }
    for (const [key, arg] of Object.entries(spec.args ?? {})) {
      if (!NAME_RE.test(key)) throw new Error(`${path}: ${spec.name}.${key} is not a valid argument name`);
      if (!arg || !FLAG_RE.test(arg.flag ?? '')) throw new Error(`${path}: ${spec.name}.${key} needs a --flag`);
    }
  }
  return { version: 1, scripts: manifest.scripts };
}

export function findScript(manifest: ScriptManifest, name: string): ScriptSpec | null {
  return manifest.scripts.find((s) => s.name === name) ?? null;
}

/** Resolve a repo-relative script path, refusing anything that escapes the repo or is missing. */
export function scriptPath(spec: ScriptSpec): string {
  const first = spec.argv[0];
  const resolved = isAbsolute(first) ? normalize(first) : resolve(repoRoot(), first);
  const root = repoRoot();
  if (!resolved.startsWith(root)) throw new Error(`${spec.name}: argv[0] is outside the repo`);
  if (!existsSync(resolved)) throw new Error(`${spec.name}: not found: ${spec.argv[0]}`);
  return resolved;
}

export interface ValidatedArgs {
  ok: boolean;
  argv?: string[];
  error?: string;
}

function checkValue(key: string, spec: ArgSpec, value: unknown): { ok: true; argv: string[] } | { ok: false; error: string } {
  if (spec.type === 'bool') {
    if (value === true) return { ok: true, argv: [spec.flag] };
    if (value === false || value === undefined || value === null) return { ok: true, argv: [] };
    return { ok: false, error: `${key} must be true or false` };
  }
  if (value === undefined || value === null) return { ok: false, error: `${key} is required` };
  const text = String(value);

  if (spec.type === 'ipv4') {
    if (!IPV4_RE.test(text)) return { ok: false, error: `${key} must be an IPv4 address` };
    return { ok: true, argv: [spec.flag, text] };
  }
  if (spec.type === 'int' || spec.type === 'number') {
    if (!(spec.type === 'int' ? INT_RE : NUM_RE).test(text)) return { ok: false, error: `${key} must be a number` };
    const n = Number(text);
    if (spec.min !== undefined && n < spec.min) return { ok: false, error: `${key} must be >= ${spec.min}` };
    if (spec.max !== undefined && n > spec.max) return { ok: false, error: `${key} must be <= ${spec.max}` };
    return { ok: true, argv: [spec.flag, String(spec.type === 'int' ? Math.trunc(n) : n)] };
  }
  if (spec.type === 'enum') {
    const allowed = spec.values ?? [];
    if (!allowed.includes(text)) return { ok: false, error: `${key} must be one of ${allowed.join(', ')}` };
    return { ok: true, argv: [spec.flag, text] };
  }
  // string
  if (text.startsWith('-')) return { ok: false, error: `${key} may not start with "-"` };
  if (spec.maxLength !== undefined && text.length > spec.maxLength) return { ok: false, error: `${key} is longer than ${spec.maxLength}` };
  if (!STRING_SAFE_RE.test(text)) return { ok: false, error: `${key} has characters that are not allowed` };
  return { ok: true, argv: [spec.flag, text] };
}

export function validateArgs(spec: ScriptSpec, args: Record<string, unknown>): ValidatedArgs {
  const given = args ?? {};
  const known = spec.args ?? {};
  for (const key of Object.keys(given)) {
    if (!Object.prototype.hasOwnProperty.call(known, key)) return { ok: false, error: `unknown argument: ${key}` };
  }
  const argv: string[] = [];
  for (const [key, argSpec] of Object.entries(known)) {
    const value = given[key];
    if (value === undefined || value === null) {
      if (argSpec.required) return { ok: false, error: `${key} is required` };
      continue;
    }
    const result = checkValue(key, argSpec, value);
    if (!result.ok) return { ok: false, error: result.error };
    argv.push(...result.argv);
  }
  return { ok: true, argv };
}

export interface RunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
  error?: string;
}

/** Run one allowlisted script. Never throws for a script failure; reports it. */
export async function runScript(spec: ScriptSpec, args: Record<string, unknown>, opts: { timeoutMs?: number; maxOutputBytes?: number } = {}): Promise<RunResult> {
  const validated = validateArgs(spec, args);
  const startedAt = Date.now();
  if (!validated.ok) {
    return { ok: false, exitCode: null, stdout: '', stderr: '', truncated: false, timedOut: false, durationMs: 0, error: validated.error };
  }
  let file: string;
  try {
    file = scriptPath(spec);
  } catch (error) {
    return { ok: false, exitCode: null, stdout: '', stderr: '', truncated: false, timedOut: false, durationMs: 0, error: (error as Error).message };
  }

  const timeoutMs = opts.timeoutMs ?? (spec.timeout_seconds ?? DEFAULT_TIMEOUT_S) * 1000;
  const maxBytes = opts.maxOutputBytes ?? spec.max_output_bytes ?? DEFAULT_MAX_OUTPUT;
  const argv = [...spec.argv.slice(1), ...(validated.argv ?? [])];

  return await new Promise<RunResult>((resolvePromise) => {
    execFile(file, argv, {
      cwd: repoRoot(),
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: Math.max(maxBytes * 2, 1_048_576),
      windowsHide: true,
      env: process.env,
    }, (error: ExecFileException | null, stdout: string, stderr: string) => {
      const durationMs = Date.now() - startedAt;
      const timedOut = Boolean(error && error.killed);
      const code = error ? (error as { code?: unknown }).code : 0;
      const exitCode = typeof code === 'number' ? code : null;
      const text = String(stdout ?? '');
      const truncated = Buffer.byteLength(text, 'utf-8') > maxBytes;
      resolvePromise({
        ok: !error,
        exitCode,
        stdout: truncated ? Buffer.from(text, 'utf-8').subarray(0, maxBytes).toString('utf-8') : text,
        stderr: String(stderr ?? '').slice(-2000),
        truncated,
        timedOut,
        durationMs,
        error: error && !timedOut ? error.message : undefined,
      });
    });
  });
}

/** Role check with the same message the caller sees. */
export function scriptAllowed(role: Role | 'unmanaged' | 'unknown' | 'disabled' | string, spec: ScriptSpec): { ok: boolean; reason?: string } {
  if (meetsRole(role, spec.min_role)) return { ok: true };
  return { ok: false, reason: `the ${role} role may not run ${spec.name} (needs ${spec.min_role}); ask a lead` };
}
