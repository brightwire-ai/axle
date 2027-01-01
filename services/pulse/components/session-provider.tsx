'use client';

import { usePathname } from 'next/navigation';
import { SessionProvider as NextSessionProvider, useSession } from 'next-auth/react';
import { useEffect, useRef } from 'react';

const PUBLIC_PREFIXES = ['/auth/signin', '/auth/operator', '/public', '/kiosk'];

function isPublicClientPath(pathname: string | null): boolean {
  if (!pathname) return true;
  return PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Watches open browser tabs via NextAuth's session poll (window focus + 5 min interval).
 * Because `/api/auth/session` is excluded from middleware activity sliding, polling detects
 * idle/max expiry and sends the tab through `/api/auth/session-expired` so stale
 * Auth.js cookies are cleared before `/auth/signin`.
 */
function SessionExpiryWatcher() {
  const { status } = useSession();
  const pathname = usePathname();
  const redirectedRef = useRef(false);

  useEffect(() => {
    if (status === 'authenticated') {
      redirectedRef.current = false;
      return;
    }
    if (status !== 'unauthenticated' || isPublicClientPath(pathname) || redirectedRef.current) {
      return;
    }
    redirectedRef.current = true;
    const search = typeof window !== 'undefined' ? window.location.search : '';
    const callbackUrl = `${pathname}${search}`;
    window.location.assign(
      `/api/auth/session-expired?callbackUrl=${encodeURIComponent(callbackUrl)}`,
    );
  }, [status, pathname]);

  return null;
}

export function SessionProvider({ children }: { children: React.ReactNode }) {
  return (
    <NextSessionProvider refetchOnWindowFocus refetchInterval={5 * 60}>
      <SessionExpiryWatcher />
      {children}
    </NextSessionProvider>
  );
}
