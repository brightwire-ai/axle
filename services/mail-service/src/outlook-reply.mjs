import { createHash } from 'node:crypto';

// Called inside the hub after resolving the authenticated actor, mailbox binding
// and original envelope from trusted storage. The agent supplies only reply text.
const disclosure = 'Prepared by the automated spoke assistant.';
const email = /^[a-z0-9!#$%&'*+/=?^`{|}~_.-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i;

function address(value) {
  if (typeof value !== 'string' || !email.test(value) || value.length > 254) {
    throw new Error('Invalid envelope address');
  }
  return value.toLowerCase();
}

function segment(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 2048 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value === '.' ||
    value === '..'
  ) {
    throw new Error('Invalid Graph resource ID');
  }
  return encodeURIComponent(value);
}

// biome-ignore lint/suspicious/noShadowRestrictedNames: name is existing; renaming is out of scope
function escape(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function replyRecipients(envelope, binding) {
  const mailbox = address(binding.mailbox);
  const allowed = new Set(binding.domains.map((d) => d.toLowerCase()));
  if (
    !allowed.has(mailbox.split('@')[1]) ||
    !Number.isSafeInteger(binding.maxRecipients) ||
    binding.maxRecipients < 1 ||
    binding.maxRecipients > 500
  )
    throw new Error('Invalid reply policy');
  const seen = new Set([mailbox]);
  const omitted = [];
  function select(items) {
    const kept = [];
    for (const item of items) {
      const value = address(item);
      if (seen.has(value)) continue;
      seen.add(value);
      if (allowed.has(value.split('@')[1])) kept.push(value);
      else omitted.push(value);
    }
    return kept;
  }
  const to = select([envelope.from, ...envelope.to]);
  const cc = select(envelope.cc);
  if (
    !to.length ||
    !to.includes(address(envelope.from)) ||
    to.length + cc.length > binding.maxRecipients
  ) {
    throw new Error('Reply outside recipient policy');
  }
  return { to, cc, omitted };
}

export function renderReply(text, omitted, history) {
  if (typeof text !== 'string' || !text.trim() || text.length > 32000)
    throw new Error('Invalid reply text');
  const paragraphs = text.trim().split(/\r?\n\s*\n/);
  const blocks = paragraphs.map((p) => {
    const lines = p.split(/\r?\n/);
    if (lines.every((l) => /^[-*] +\S/.test(l))) {
      return (
        '<ul>' +
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        lines.map((l) => '<li>' + escape(l.replace(/^[-*] +/, '')) + '</li>').join('') +
        '</ul>'
      );
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    return '<p>' + lines.map(escape).join('<br>') + '</p>';
  });
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const notice = omitted.length ? 'External recipients omitted: ' + omitted.join(', ') + '.' : '';
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  if (notice) blocks.push('<p>' + escape(notice) + '</p>');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  blocks.push('<p><i>' + disclosure + '</i></p>');
  if (history)
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    blocks.push('<blockquote>' + escape(history).replace(/\r?\n/g, '<br>') + '</blockquote>');
  return {
    html: blocks.join(''),
    text: [text.trim(), notice, disclosure, history].filter(Boolean).join('\n\n'),
  };
}

// fetch must not automatically retry POST or follow redirect responses with a token.
export function exchangeClient({ getToken, fetchImpl = fetch }) {
  return async function request(method, path, payload, expected, preferText = false) {
    const headers = {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      Authorization: 'Bearer ' + (await getToken()),
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      Prefer: 'IdType="ImmutableId"' + (preferText ? ', outlook.body-content-type="text"' : ''),
    };
    if (payload !== undefined) headers['Content-Type'] = 'application/json';
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const response = await fetchImpl('https://graph.microsoft.com/v1.0' + path, {
      method,
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    if (response.status !== expected) {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const failure = new Error('Exchange request failed (' + response.status + ')');
      failure.exchangeStatus = response.status;
      // 4xx other than timeout and throttle means Graph rejected the call before accepting it.
      // 408, 429, 5xx and transport failures stay ambiguous: the send may already have happened.
      failure.exchangeDefinite =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429;
      throw failure;
    }
    if (expected !== 202) return response.json();
  };
}

function recipientsOf(rows) {
  if (!Array.isArray(rows)) throw new Error('Missing draft recipients');
  return rows.map((r) => address(r.emailAddress.address)).sort();
}
function same(rows, expected) {
  return JSON.stringify(recipientsOf(rows)) === JSON.stringify([...expected].sort());
}
function graphRecipients(list) {
  return list.map((value) => ({ emailAddress: { address: value } }));
}

// Best-effort removal of a draft this call created and did not send. A 404 means it is already gone.
async function deleteDraft(graph, path) {
  try {
    await graph('DELETE', path, undefined, 204);
    return true;
  } catch (error) {
    return error?.exchangeStatus === 404;
  }
}

// Store this fingerprint only after a trusted review decision. It binds the
// exact answer rendering and disclosed omissions to its authorized audience.
// Source history is restored from the original Graph message after approval.
export function reviewDigest(inbound, binding, text) {
  const { to, cc, omitted } = replyRecipients(inbound, binding);
  const rendered = renderReply(text, omitted, '');
  return createHash('sha256')
    .update(
      JSON.stringify([
        'axle-email-review-v1',
        inbound.tenant,
        inbound.mailboxId,
        inbound.inboundId,
        inbound.conversationId,
        inbound.messageId,
        inbound.actor,
        address(binding.mailbox),
        to,
        cc,
        omitted,
        rendered.html,
        rendered.text,
      ]),
    )
    .digest('hex');
}

export async function replyToInbound({ ledger, graph, inbound, binding, actor, text }) {
  if (
    !binding ||
    !inbound ||
    !actor ||
    actor !== inbound.actor ||
    binding.tenant !== inbound.tenant ||
    binding.mailboxId !== inbound.mailboxId ||
    !inbound.inboundId ||
    !inbound.conversationId ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(binding.tenant)
  )
    throw new Error('Reply binding mismatch');
  const recipients = replyRecipients(inbound, binding);
  const review = inbound.review;
  if (
    review?.decision !== 'approved' ||
    typeof review.reviewer !== 'string' ||
    !review.reviewer.trim() ||
    review.digest !== reviewDigest(inbound, binding, text)
  )
    throw new Error('Missing matching trusted review');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const messages = '/users/' + segment(binding.mailboxId) + '/messages/';
  const original = messages + segment(inbound.messageId);
  const claim = await ledger.claim(inbound, binding.maxDailyReplies);
  if (claim.status !== 'claimed') return { status: claim.status };
  const markers = [
    { name: 'X-Axle-Agent-Email', value: '1' },
    { name: 'X-Axle-Agent-Tenant', value: binding.tenant },
    { name: 'X-Axle-Mail', value: 'email-channel' },
    { name: 'X-Auto-Response-Suppress', value: 'All' },
  ];
  // A draft created before send is deleted when this attempt will not send it.
  // Never send a draft prepared under a lost lease. An ambiguous send acknowledgment
  // leaves the draft in place for Sent Items reconciliation.
  let path, draft;
  try {
    draft = await graph(
      'POST',
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      original + '/createReplyAll',
      { message: { internetMessageHeaders: markers } },
      201,
    );
    if (!draft.isDraft || draft.conversationId !== inbound.conversationId)
      throw new Error('Unexpected reply draft');
    path = messages + segment(draft.id);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const quoted = await graph('GET', path + '?$select=body', undefined, 200, true);
    if (
      quoted.body?.contentType?.toLowerCase() !== 'text' ||
      typeof quoted.body.content !== 'string'
    ) {
      throw new Error('Missing plain-text quoted history');
    }
    const content = renderReply(text, recipients.omitted, quoted.body.content);
    await graph(
      'PATCH',
      path,
      {
        body: { contentType: 'HTML', content: content.html },
        toRecipients: graphRecipients(recipients.to),
        ccRecipients: graphRecipients(recipients.cc),
        bccRecipients: [],
      },
      200,
    );
    const check = await graph(
      'GET',
      path +
        '?$select=id,isDraft,conversationId,toRecipients,ccRecipients,bccRecipients,internetMessageHeaders',
      undefined,
      200,
    );
    if (
      check.id !== draft.id ||
      !check.isDraft ||
      check.conversationId !== inbound.conversationId ||
      !same(check.toRecipients, recipients.to) ||
      !same(check.ccRecipients, recipients.cc) ||
      !same(check.bccRecipients, []) ||
      !markers.every((m) =>
        check.internetMessageHeaders?.some(
          (h) => h.name.toLowerCase() === m.name.toLowerCase() && h.value === m.value,
        ),
      )
    ) {
      throw new Error('Reply draft verification failed');
    }
  } catch (error) {
    if (path) await deleteDraft(graph, path);
    await ledger.release(inbound, claim.owner);
    throw error;
  }
  if (!(await ledger.arm(inbound, claim.owner, draft.id))) {
    await deleteDraft(graph, path);
    return { status: 'claim-lost' };
  }
  try {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    await graph('POST', path + '/send', undefined, 202);
  } catch (error) {
    if (error?.exchangeDefinite && (await deleteDraft(graph, path)))
      await ledger.abort(inbound, claim.owner, draft.id);
    throw error;
  }
  await ledger.accept(inbound, claim.owner);
  return { status: 'accepted' };
}

// Operator recovery requires positive evidence of the recorded immutable draft
// in this mailbox's Sent Items. A missing or still-draft message never permits
// another send. This read operation is separate from the agent-facing tool.
export async function reconcileOutlookReply({ ledger, graph, inbound, binding }) {
  if (inbound.tenant !== binding.tenant || inbound.mailboxId !== binding.mailboxId) {
    throw new Error('Reply binding mismatch');
  }
  const id = await ledger.pending(inbound);
  if (!id) return { status: 'no-pending-send' };
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const user = '/users/' + segment(binding.mailboxId);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const sent = await graph('GET', user + '/mailFolders/sentitems?$select=id', undefined, 200);
  const message = await graph(
    'GET',
    user +
      '/messages/' +
      segment(id) +
      '?$select=id,isDraft,conversationId,parentFolderId,sentDateTime,toRecipients,ccRecipients,bccRecipients',
    undefined,
    200,
  );
  const recipients = replyRecipients(inbound, binding);
  if (
    !sent.id ||
    message.parentFolderId !== sent.id ||
    message.id !== id ||
    message.conversationId !== inbound.conversationId ||
    message.isDraft !== false ||
    !Number.isFinite(Date.parse(message.sentDateTime)) ||
    !same(message.toRecipients, recipients.to) ||
    !same(message.ccRecipients, recipients.cc) ||
    !same(message.bccRecipients, [])
  ) {
    return { status: 'pending-reconciliation' };
  }
  return { status: (await ledger.confirm(inbound, id)) ? 'accepted' : 'record-changed' };
}
