import { bothOrNeither, httpRoundTrip } from '../lib/http.mjs';
import { skip } from '../lib/outcome.mjs';

export const id = 'mail-roundtrip';

export async function run(ctx) {
  const pair = bothOrNeither(ctx.env.AXLE_MAIL_SEND_URL, ctx.env.AXLE_MAIL_READ_URL);
  if (pair === 'absent') return skip('AXLE_MAIL_SEND_URL and AXLE_MAIL_READ_URL are not set');
  if (pair === 'partial') return skip('AXLE_MAIL_SEND_URL and AXLE_MAIL_READ_URL must both be set');
  return httpRoundTrip(ctx, {
    sendUrl: ctx.env.AXLE_MAIL_SEND_URL,
    readUrl: ctx.env.AXLE_MAIL_READ_URL,
    token: ctx.env.AXLE_MAIL_TOKEN || '',
    label: 'mail',
  });
}

export default { id, run };
