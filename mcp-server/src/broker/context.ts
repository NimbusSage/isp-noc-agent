/**
 * Who is calling, for one request only.
 *
 * The broker authenticates a token into a handle and role, then runs the tool
 * call inside `runAs(...)`. Everything downstream that needs to know who asked
 * reads `currentCaller()`: the audit logger stamps the handle, and the
 * credential resolver filters personal pools. AsyncLocalStorage is per async
 * context, so two techs calling at the same time never see each other's handle.
 *
 * There is no caller on the stdio transport (a person at their own machine, no
 * roster enforcement there), so `currentCaller()` is undefined and every
 * existing behaviour is unchanged.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type CallerRole = 'viewer' | 'tech' | 'lead';

export interface CallerContext {
  /** Team handle the token belongs to. */
  handle: string;
  /** Role resolved from the roster at request time (never from the token). */
  role: CallerRole;
  /** How this call arrived. */
  via: 'broker-http';
  /** Token record id, for the audit trail (never the token itself). */
  tokenId?: string;
}

const storage = new AsyncLocalStorage<CallerContext>();

export function runAs<T>(context: CallerContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentCaller(): CallerContext | undefined {
  return storage.getStore();
}

/** The handle to stamp on an audit record, or undefined on a single-person install. */
export function currentOperator(): string | undefined {
  return storage.getStore()?.handle;
}
