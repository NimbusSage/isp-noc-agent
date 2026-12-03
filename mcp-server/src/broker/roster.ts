/**
 * Roles come from the roster at request time, never from the token.
 *
 * `site-pack/team.json` is the single source of truth (`scripts/team.py` writes
 * it, `scripts/pack.py` shares it). A token stores only the handle, so demoting
 * or disabling someone takes effect on their next call — there is no stale
 * role baked into a 30-day credential.
 *
 * Same rules as `scripts/team.py`: no roster file means a single-person install
 * and nothing is restricted (`unmanaged`). With a roster, an unknown or missing
 * member can read and nothing more.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from './state.js';

export type Role = 'viewer' | 'tech' | 'lead';
export const ROLES: readonly Role[] = ['viewer', 'tech', 'lead'];

export interface RoleResolution {
  /** `unmanaged` = no roster file; `unknown` = not in the roster or a bad entry. */
  role: Role | 'unmanaged' | 'unknown' | 'disabled';
  source: string;
  problem?: string;
}

export function rosterPath(env: NodeJS.ProcessEnv = process.env): string {
  const pack = (env.NOC_SITE_PACK_DIR ?? '').trim();
  return join(pack || join(repoRoot(), 'site-pack'), 'team.json');
}

export function resolveRole(handle: string, env: NodeJS.ProcessEnv = process.env): RoleResolution {
  const path = rosterPath(env);
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { role: 'unmanaged', source: path };
    return { role: 'unknown', source: path, problem: `${path}: ${(error as Error).message}` };
  }

  let roster: unknown;
  try {
    roster = JSON.parse(text);
  } catch {
    return { role: 'unknown', source: path, problem: `${path} is not valid JSON` };
  }
  const members = (roster as { members?: unknown } | null)?.members;
  if (!members || typeof members !== 'object') {
    return { role: 'unknown', source: path, problem: `${path} must be an object with a "members" object` };
  }

  const canonical = (handle ?? '').trim().toLowerCase();
  if (!canonical) return { role: 'unknown', source: path, problem: 'no handle on the token' };
  if (canonical === 'batch' || canonical.startsWith('batch:')) {
    // Batch runs are governed by the AGENTS.md gates, not by the roster.
    return { role: 'unmanaged', source: path };
  }

  const member = (members as Record<string, unknown>)[canonical];
  if (!member || typeof member !== 'object') {
    return { role: 'unknown', source: path, problem: `${canonical} is not in the roster (${path})` };
  }
  const entry = member as { role?: unknown; active?: unknown };
  if (entry.active === false) return { role: 'disabled', source: path, problem: `${canonical} is disabled` };
  if (typeof entry.role !== 'string' || !ROLES.includes(entry.role as Role)) {
    return { role: 'unknown', source: path, problem: `${canonical} has an invalid role` };
  }
  return { role: entry.role as Role, source: path };
}

/**
 * `pools.<deviceType>.scope` from the roster, the team's declared intent. An
 * unreadable or absent roster returns {} (every pool shared), matching the
 * single-person install. The credential store's own `pools` block wins when it
 * names a scope, so a store can be locked down without a roster change.
 */
export function poolScopes(env: NodeJS.ProcessEnv = process.env): Record<string, 'shared' | 'personal'> {
  const path = rosterPath(env);
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return {};
  }
  let pools: unknown;
  try {
    pools = (JSON.parse(text) as { pools?: unknown } | null)?.pools;
  } catch {
    return {};
  }
  if (!pools || typeof pools !== 'object') return {};
  const out: Record<string, 'shared' | 'personal'> = {};
  for (const [deviceType, value] of Object.entries(pools as Record<string, unknown>)) {
    const scope = (value as { scope?: unknown } | null)?.scope;
    if (scope === 'personal' || scope === 'shared') out[deviceType] = scope;
  }
  return out;
}
