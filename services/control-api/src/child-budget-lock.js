// The child-budget lock holds one pool client for the critical section.
// Queries in that section must use the same client, or a small pool deadlocks.

import { AsyncLocalStorage } from 'node:async_hooks';

export const childBudgetLockStore = new AsyncLocalStorage();

/** The locked client when this pool holds the child-budget lock, else the pool. */
export function childBudgetQueryTarget(pool) {
  const store = childBudgetLockStore.getStore();
  if (store?.client && store.pool === pool) return store.client;
  return pool;
}
