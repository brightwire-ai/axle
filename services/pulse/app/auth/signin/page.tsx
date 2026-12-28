'use client';

import { useSearchParams } from 'next/navigation';
import { signIn } from 'next-auth/react';
import { Suspense } from 'react';

function useClientName() {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  if (typeof window !== 'undefined' && (window as any).__PULSE_CLIENT_NAME) {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    return (window as any).__PULSE_CLIENT_NAME;
  }
  return process.env.NEXT_PUBLIC_PULSE_CLIENT_NAME || 'Pulse';
}

function SignInForm() {
  const clientName = useClientName();
  const searchParams = useSearchParams();
  const callbackUrl = searchParams.get('callbackUrl') ?? '/';
  const error = searchParams.get('error');

  return (
    <div className="flex min-h-screen items-center justify-center bg-brand-surface">
      <div className="w-full max-w-sm space-y-6 rounded-2xl border border-brand-border bg-brand-surface-low p-8 shadow-lg">
        {/* Brand */}
        <div className="flex flex-col items-center gap-3">
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-brand-purple text-brand-gold shadow-[var(--shadow-brand-sm)]">
            {/** biome-ignore lint/a11y/noSvgWithoutTitle: svg markup is existing */}
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-7 w-7"
            >
              <path d="M13 2 4.5 13.5h6L11 22l8.5-11.5h-6L13 2z" />
            </svg>
          </span>
          <div className="text-center">
            <h1 className="text-xl font-extrabold text-brand-purple tracking-tight">
              {clientName}
            </h1>
            <p className="mt-1 text-sm text-brand-ink-soft">Sign in to continue</p>
          </div>
        </div>

        {/* Error */}
        {error && (
          <div className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error === 'OAuthAccountNotLinked'
              ? 'This email is already associated with another account.'
              : 'Authentication failed. Please try again.'}
          </div>
        )}

        {/* SSO Button */}
        {/** biome-ignore lint/a11y/useButtonType: default button type is existing behavior */}
        <button
          onClick={() => signIn('keycloak', { callbackUrl })}
          className="flex w-full items-center justify-center gap-3 rounded-xl bg-brand-purple px-4 py-3 text-sm font-semibold text-brand-surface shadow-[var(--shadow-brand-sm)] transition-all hover:brightness-110 active:scale-[0.98]"
        >
          <span className="material-symbol text-lg text-brand-gold">lock</span>
          Sign in with SSO
        </button>

        <p className="text-center text-xs text-brand-ink-soft">
          Single sign-on through your organization&apos;s identity provider
        </p>
      </div>
    </div>
  );
}

export default function SignInPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-brand-surface">
          <p className="text-brand-ink-soft">Loading…</p>
        </div>
      }
    >
      <SignInForm />
    </Suspense>
  );
}
