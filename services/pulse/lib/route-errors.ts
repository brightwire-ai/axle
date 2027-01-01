import { NextResponse } from 'next/server';

/** Log the failure server-side and return a generic JSON error. Status is unchanged. */
export function signedInRouteFailure(
  err: unknown,
  { status, error, logLabel }: { status: number; error: string; logLabel: string },
): NextResponse {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(`${logLabel}: ${detail}`);
  return NextResponse.json({ error }, { status });
}
