import type { CredentialStore, DeviceTypeCredential, DeviceTypeGroup, DeviceType, ExactDeviceCredential, PoolScope } from './schema.js';
import { currentCaller } from '../broker/context.js';
import { poolScopes } from '../broker/roster.js';

const USER_TAG = 'user:';
const HANDLE_RE = /^[a-z][a-z0-9._-]{1,30}$/;

export interface ResolveOptions {
  /** Caller handle; defaults to the broker's per-request context, undefined on stdio. */
  handle?: string;
  /** Override the declared scope (tests, and `team.py` diagnostics). */
  scope?: PoolScope;
}

export class CredentialResolver {
  private store: CredentialStore;

  constructor(store: CredentialStore) {
    this.store = store;
  }

  /**
   * Credentials for a device type, highest priority first.
   *
   * Two rules narrow the pool, and neither of them can widen it:
   *
   * * `personal` scope (the store's `pools`, else the roster's `pools`) returns
   *   only entries tagged `user:<caller>`. With no caller — a batch run, or a
   *   script on the hub — it returns nothing: a personal login is never served
   *   to somebody else.
   * * `shared` scope skips every `user:` entry, so a personal credential can
   *   never be used by a colleague even by accident.
   *
   * On a single-person install (`no caller`) shared pools behave exactly as
   * before, which is what every existing test and deployment relies on.
   */
  resolveByType(deviceType: DeviceType, options: ResolveOptions = {}): DeviceTypeCredential[] {
    const group = this.store.deviceTypes.find(g => g.deviceType === deviceType);
    if (!group) return [];

    const handle = (options.handle ?? currentCaller()?.handle ?? '').trim().toLowerCase();
    const scope: PoolScope = options.scope
      ?? this.store.pools?.[deviceType]?.scope
      ?? poolScopes()[deviceType]
      ?? 'shared';

    let candidates: DeviceTypeCredential[];
    if (scope === 'personal') {
      if (!HANDLE_RE.test(handle)) return [];
      candidates = group.credentials.filter(c => (c.tags ?? []).includes(USER_TAG + handle));
    } else {
      candidates = group.credentials.filter(c => !(c.tags ?? []).some(t => t.startsWith(USER_TAG)));
    }
    return [...candidates].sort((a, b) => b.priority - a.priority);
  }

  /**
   * Resolve exactly one device-bound credential by a canonical ID supplied by a trusted inventory.
   * Matching is case-insensitive after trimming. Ambiguous bindings fail closed. No type-wide fallback.
   *
   * A binding tagged `user:<handle>` belongs to that person; a broker call from
   * anybody else is refused rather than falling back to another credential, and
   * a session with no caller (stdio, batch) is refused too.
   */
  resolveExactDevice(deviceType: DeviceType, deviceId: string, host: string, options: ResolveOptions = {}): DeviceTypeCredential | null {
    const canonicalId = deviceId.trim().toLowerCase();
    const canonicalHost = host.trim().toLowerCase();
    if (!canonicalId || !canonicalHost) return null;

    const caller = (options.handle ?? currentCaller()?.handle ?? '').trim().toLowerCase();
    const matches: ExactDeviceCredential[] = (this.store.exactDeviceCredentials ?? []).filter(binding =>
      binding.deviceType === deviceType &&
      binding.deviceId.trim().toLowerCase() === canonicalId &&
      binding.host.trim().toLowerCase() === canonicalHost,
    );
    if (matches.length !== 1) return null;

    // A personal binding is served only through the broker, to its owner. A
    // local stdio session cannot prove who it is, so it gets nothing rather
    // than somebody else's device login (fail closed).
    const owner = (matches[0].credential.tags ?? []).find(t => t.startsWith(USER_TAG))?.slice(USER_TAG.length) ?? '';
    if (owner && owner !== caller) return null;
    return matches[0].credential;
  }

  getPolicy(deviceType: DeviceType): DeviceTypeGroup['policy'] | null {
    const group = this.store.deviceTypes.find(g => g.deviceType === deviceType);
    return group?.policy ?? null;
  }

  listDeviceTypes(): DeviceType[] {
    return this.store.deviceTypes.map(g => g.deviceType);
  }
}
