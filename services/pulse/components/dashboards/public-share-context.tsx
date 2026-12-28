'use client';

import { createContext, type ReactNode, useContext } from 'react';

/**
 * Share token for public dashboard pages. Panels read this so data fetches
 * go through /api/public/datasets/... instead of the authed query path.
 * Authed dashboards omit the provider — context is null and behavior is unchanged.
 */
export const PublicShareTokenContext = createContext<string | null>(null);

export function PublicShareTokenProvider({
  token,
  children,
}: {
  token: string;
  children: ReactNode;
}) {
  return (
    <PublicShareTokenContext.Provider value={token}>{children}</PublicShareTokenContext.Provider>
  );
}

export function usePublicShareToken(): string | null {
  return useContext(PublicShareTokenContext);
}
