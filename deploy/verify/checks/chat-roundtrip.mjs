import { bothOrNeither, httpRoundTrip } from '../lib/http.mjs';
import { fail, pass, skip } from '../lib/outcome.mjs';

export const id = 'chat-roundtrip';

// Teams on an Azure install (AXLE_TEAMS_SEND_URL / AXLE_TEAMS_READ_URL).
// The hub chat card also accepts AXLE_CHAT_SEND_URL / AXLE_CHAT_READ_URL
// (Mattermost or another surface). A configured pair must echo the probe.
export async function run(ctx) {
  const teams = bothOrNeither(ctx.env.AXLE_TEAMS_SEND_URL, ctx.env.AXLE_TEAMS_READ_URL);
  const chat = bothOrNeither(ctx.env.AXLE_CHAT_SEND_URL, ctx.env.AXLE_CHAT_READ_URL);
  if (teams === 'partial')
    return skip('AXLE_TEAMS_SEND_URL and AXLE_TEAMS_READ_URL must both be set');
  if (chat === 'partial') return skip('AXLE_CHAT_SEND_URL and AXLE_CHAT_READ_URL must both be set');
  if (teams !== 'ready' && chat !== 'ready')
    return skip('neither Teams nor chat send/read URLs are set');
  const parts = [];
  if (teams === 'ready') {
    parts.push(
      await httpRoundTrip(ctx, {
        sendUrl: ctx.env.AXLE_TEAMS_SEND_URL,
        readUrl: ctx.env.AXLE_TEAMS_READ_URL,
        token: ctx.env.AXLE_TEAMS_TOKEN || '',
        label: 'teams',
      }),
    );
  }
  if (chat === 'ready') {
    parts.push(
      await httpRoundTrip(ctx, {
        sendUrl: ctx.env.AXLE_CHAT_SEND_URL,
        readUrl: ctx.env.AXLE_CHAT_READ_URL,
        token: ctx.env.AXLE_CHAT_TOKEN || '',
        label: 'chat',
      }),
    );
  }
  if (parts.some((part) => part.status === 'skip'))
    return parts.find((part) => part.status === 'skip');
  if (parts.some((part) => part.status === 'fail')) {
    return fail(
      parts
        .filter((part) => part.status === 'fail')
        .map((part) => part.reason)
        .join('; '),
      parts.flatMap((part) => part.evidence || []),
    );
  }
  return pass(parts.flatMap((part) => part.evidence || []));
}

export default { id, run };
