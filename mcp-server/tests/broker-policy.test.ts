import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { READ_TOOLS, meetsRole, minRoleForTool, toolAllowed } from '../src/broker/policy.js';
import { poolScopes, resolveRole } from '../src/broker/roster.js';

const TEST_DIR = '/tmp/noc-mcp-test-broker-policy';
const ENV = { NOC_SITE_PACK_DIR: TEST_DIR } as NodeJS.ProcessEnv;

describe('role gate', () => {
  it('lets every role read and only lead write', () => {
    for (const tool of READ_TOOLS) {
      expect(toolAllowed('viewer', tool).ok).toBe(true);
      expect(toolAllowed('tech', tool).ok).toBe(true);
      expect(toolAllowed('lead', tool).ok).toBe(true);
    }
    for (const tool of ['routeros-write', 'routeros-temp-access', 'snmp-config', 'librenms-add-device', 'temp-ospf-apply']) {
      expect(minRoleForTool(tool)).toBe('lead');
      expect(toolAllowed('viewer', tool).ok).toBe(false);
      expect(toolAllowed('tech', tool).ok).toBe(false);
      expect(toolAllowed('lead', tool).ok).toBe(true);
    }
  });

  it('fails closed for a tool it does not know', () => {
    expect(toolAllowed('viewer', 'some-future-tool').ok).toBe(false);
    expect(toolAllowed('tech', 'some-future-tool').reason).toMatch(/needs lead/);
  });

  it('leaves a single-person install and batch runs unrestricted, and an unknown member read only', () => {
    expect(toolAllowed('unmanaged', 'routeros-write').ok).toBe(true);
    expect(toolAllowed('unknown', 'run-diagnostics').ok).toBe(true);
    expect(toolAllowed('unknown', 'routeros-write').ok).toBe(false);
    expect(toolAllowed('disabled', 'run-diagnostics').ok).toBe(false);
  });

  it('ranks viewer < tech < lead', () => {
    expect(meetsRole('viewer', 'viewer')).toBe(true);
    expect(meetsRole('viewer', 'tech')).toBe(false);
    expect(meetsRole('tech', 'lead')).toBe(false);
    expect(meetsRole('lead', 'lead')).toBe(true);
  });
});

describe('roster roles and pool scopes', () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  function writeRoster(roster: unknown) {
    writeFileSync(join(TEST_DIR, 'team.json'), JSON.stringify(roster));
  }

  it('reads the role from the roster on every call, so a demotion is immediate', () => {
    writeRoster({ version: 1, members: { alice: { name: 'Alice', role: 'lead', active: true } }, pools: {} });
    expect(resolveRole('alice', ENV).role).toBe('lead');
    writeRoster({ version: 1, members: { alice: { name: 'Alice', role: 'viewer', active: true } }, pools: {} });
    expect(resolveRole('alice', ENV).role).toBe('viewer');
    writeRoster({ version: 1, members: { alice: { name: 'Alice', role: 'viewer', active: false } }, pools: {} });
    expect(resolveRole('alice', ENV).role).toBe('disabled');
    expect(resolveRole('bob', ENV).role).toBe('unknown');
  });

  it('is a single-person install when there is no roster file', () => {
    expect(resolveRole('anyone', ENV)).toMatchObject({ role: 'unmanaged' });
    expect(poolScopes(ENV)).toEqual({});
  });

  it('reads pool scopes and ignores an invalid one', () => {
    writeRoster({
      version: 1,
      members: { alice: { name: 'Alice', role: 'tech', active: true } },
      pools: { 'ubnt-wave': { scope: 'personal' }, 'mikrotik-ssh': { scope: 'shared' }, broken: { scope: 'nonsense' } },
    });
    expect(poolScopes(ENV)).toEqual({ 'ubnt-wave': 'personal', 'mikrotik-ssh': 'shared' });
  });

  it('fails closed on an unreadable roster', () => {
    writeFileSync(join(TEST_DIR, 'team.json'), '{nope');
    expect(resolveRole('alice', ENV).role).toBe('unknown');
    expect(poolScopes(ENV)).toEqual({});
  });
});
