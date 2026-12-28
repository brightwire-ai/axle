import { NextResponse } from 'next/server';

export {
  buildModelAuthDirective,
  cancelModelAuthDirective,
  readModelAuthDirective,
  saveAssistantFailover,
  saveGatewayFailover,
  startModelAuthDirective,
  submitModelAuthCode,
} from './model-auth';

/** Response mapping for the hub model-auth route handlers (MS03 + hub-assistant). */

const NO_STORE = { 'Cache-Control': 'no-store' };
export const MODEL_AUTH_RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was started; try again in a moment.';

export function respondModelAuth<T>(
  r: { ok: true; data: T } | { ok: false; status: number; notice: string },
  callbackPath = '/models',
): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
  const status = [400, 401, 403, 404, 409].includes(r.status) ? r.status : 502;
  const reauth = r.status === 401;
  return NextResponse.json(
    {
      error: r.notice,
      ...(reauth
        ? {
            reauth: true,
            signInPath: `/auth/signin?callbackUrl=${encodeURIComponent(callbackPath)}`,
          }
        : {}),
    },
    { status, headers: NO_STORE },
  );
}
