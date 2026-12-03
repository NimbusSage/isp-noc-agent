/**
 * What a role may call, enforced on the central box.
 *
 * This narrows, never widens: every gate inside the tool (kill switch, write
 * scope, exact-device binding, transport acknowledgement) still has to pass
 * afterwards. A `lead` who is refused by `NOC_WRITE_ENABLED` here is refused
 * exactly as before; the role check only removes the ability to try.
 *
 * Fail closed: a tool that is not an explicit read needs `lead`. Adding a tool
 * to the server therefore does not quietly become available to viewers — it
 * stays lead-only until it is listed here.
 *
 * `run-script` is listed as `viewer` because the per-script minimum role lives
 * in `scripts/broker_scripts.json` and is checked by the script runner itself.
 */
import type { Role } from './roster.js';

const RANK: Record<Role, number> = { viewer: 1, tech: 2, lead: 3 };

/** Read-only tools. Everything else needs `lead`. */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  'run-diagnostics',
  'run-exact-device-diagnostics',
  'list-device-types',
  'lookup-device-by-exact-ip',
]);

/** Tools whose minimum role is decided elsewhere (the script manifest). */
const PER_SCRIPT_TOOLS: ReadonlySet<string> = new Set(['run-script']);

export function minRoleForTool(tool: string): Role {
  if (READ_TOOLS.has(tool) || PER_SCRIPT_TOOLS.has(tool)) return 'viewer';
  return 'lead';
}

/** `unmanaged` (no roster) and `batch` are not restricted here, exactly as in scripts/team.py. */
export function meetsRole(role: Role | 'unmanaged' | string, min: Role): boolean {
  if (role === 'unmanaged') return true;
  const rank = RANK[role as Role];
  if (rank === undefined) return min === 'viewer' && role === 'unknown';
  return rank >= RANK[min];
}

export interface ToolGate {
  ok: boolean;
  reason?: string;
}

export function toolAllowed(role: Role | 'unmanaged' | string, tool: string): ToolGate {
  const min = minRoleForTool(tool);
  if (meetsRole(role, min)) return { ok: true };
  return {
    ok: false,
    reason: `the ${role} role may not call ${tool} (needs ${min}); ask a lead`,
  };
}
