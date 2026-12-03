import { describe, it, expect } from 'vitest';
import { CredentialStoreSchema } from '../src/credentials/schema.js';
import { CredentialResolver } from '../src/credentials/resolver.js';
import { runAs, type CallerContext } from '../src/broker/context.js';

const ALICE: CallerContext = { handle: 'alice', role: 'tech', via: 'broker-http' };
const BOB: CallerContext = { handle: 'bob', role: 'tech', via: 'broker-http' };

function store(overrides: Record<string, unknown> = {}) {
  return CredentialStoreSchema.parse({
    version: 2,
    deviceTypes: [
      {
        deviceType: 'mikrotik-ssh',
        credentials: [
          { name: 'shared-admin', username: 'noc', password: 'not-a-real-secret' },
          { name: 'alice-admin', username: 'alice', password: 'not-a-real-secret', tags: ['user:alice'] },
          { name: 'bob-admin', username: 'bob', password: 'not-a-real-secret', tags: ['user:bob'], priority: 10 },
        ],
      },
    ],
    ...overrides,
  });
}

describe('credential store v2', () => {
  it('reads a v1 file unchanged: no pools block means every pool is shared', () => {
    const v1 = CredentialStoreSchema.parse({
      version: 1,
      deviceTypes: [{ deviceType: 'ubnt-airos', credentials: [{ name: 'admin', username: 'ubnt', password: 'x' }] }],
    });
    expect(v1.version).toBe(1);
    expect(v1.pools).toEqual({});
    const resolver = new CredentialResolver(v1);
    expect(resolver.resolveByType('ubnt-airos').map((c) => c.name)).toEqual(['admin']);
  });

  it('serves a personal pool to its owner only', () => {
    const resolver = new CredentialResolver(store({ pools: { 'mikrotik-ssh': { scope: 'personal' } } }));
    const mine = runAs(ALICE, () => resolver.resolveByType('mikrotik-ssh'));
    expect(mine.map((c) => c.name)).toEqual(['alice-admin']);
    expect(runAs(BOB, () => resolver.resolveByType('mikrotik-ssh')).map((c) => c.name)).toEqual(['bob-admin']);
    // No caller (a batch run, or a hub script): fail closed, never someone else's login.
    expect(resolver.resolveByType('mikrotik-ssh')).toEqual([]);
  });

  it('never serves a personal credential through a shared pool', () => {
    const resolver = new CredentialResolver(store());
    expect(runAs(ALICE, () => resolver.resolveByType('mikrotik-ssh')).map((c) => c.name)).toEqual(['shared-admin']);
    expect(resolver.resolveByType('mikrotik-ssh').map((c) => c.name)).toEqual(['shared-admin']);
    // A roster-level personal scope is honoured too.
    expect(resolver.resolveByType('mikrotik-ssh', { scope: 'personal', handle: 'bob' }).map((c) => c.name)).toEqual(['bob-admin']);
  });

  it('refuses an exact-device binding that belongs to someone else', () => {
    const data = CredentialStoreSchema.parse({
      version: 2,
      deviceTypes: [],
      exactDeviceCredentials: [
        {
          deviceType: 'customer-airos',
          deviceId: 'cpe-1',
          host: '10.0.0.9',
          credential: { name: 'cpe', username: 'ubnt', password: 'x', tags: ['user:alice'] },
        },
      ],
    });
    const resolver = new CredentialResolver(data);
    expect(runAs(ALICE, () => resolver.resolveExactDevice('customer-airos', 'cpe-1', '10.0.0.9'))).not.toBeNull();
    expect(runAs(BOB, () => resolver.resolveExactDevice('customer-airos', 'cpe-1', '10.0.0.9'))).toBeNull();
    // A local session cannot prove who it is, so a personal binding is refused.
    expect(resolver.resolveExactDevice('customer-airos', 'cpe-1', '10.0.0.9')).toBeNull();
  });
});
