// Inputs come from a mailbox-bound Graph read and a directory lookup in the same
// tenant. Webhook payloads, attachments and headers embedded in body text are not inputs.
export class OutlookPolicyError extends Error {}

type Recipient = { emailAddress: { address: string } };
type ItemBody = { contentType: string; content: string };

export interface OutlookItem {
  id: string;
  conversationId: string;
  subject: string;
  isDraft: boolean;
  from: Recipient;
  sender: Recipient;
  toRecipients: Recipient[];
  ccRecipients: Recipient[];
  body: ItemBody;
  uniqueBody?: ItemBody;
  internetMessageHeaders: { name: string; value: string }[];
}

export interface OutlookMember {
  id: string;
  mail: string;
  userType: string;
  accountEnabled: boolean;
}

const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function address(recipient: Recipient): string {
  const value = recipient.emailAddress.address.trim().toLowerCase();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (!/^[^@\s<>\x00-\x1f]+@[^@\s<>\x00-\x1f]+$/.test(value)) {
    throw new OutlookPolicyError('invalid-envelope');
  }
  return value;
}

function splitNote(item: OutlookItem) {
  if (
    item.body.contentType.toLowerCase() !== 'text' ||
    (item.uniqueBody && item.uniqueBody.contentType.toLowerCase() !== 'text')
  ) {
    throw new OutlookPolicyError('text-body-required');
  }
  const body = item.body.content.replace(/\r\n?/g, '\n');
  const unique = item.uniqueBody?.content.replace(/\r\n?/g, '\n').trim();
  const separator =
    /^(?:[ \t]*-{2,}[ \t]*(?:Original Message|Forwarded message)[ \t]*-{2,}|Begin forwarded message:|On [^\n]+ wrote:|From:[^\n]*\n(?=(?:[^\n]*\n){0,6}(?:Sent|Date|To|Subject):)|>)/im;
  const note = unique || body;
  const boundary = note.search(separator);
  if (boundary >= 0) {
    return { instruction: note.slice(0, boundary).trim(), reference: body };
  }
  if (/^\s*(?:fw|fwd|re):/i.test(item.subject) && (!unique || unique === body.trim())) {
    return { instruction: '', reference: body };
  }
  return { instruction: note.trim(), reference: unique && unique !== body.trim() ? body : '' };
}

export function normalizeOutlookItem(
  item: OutlookItem,
  member: OutlookMember,
  policy: { mailbox: string; orgDomains: readonly string[] },
) {
  const mailbox = policy.mailbox.toLowerCase();
  const orgDomains = new Set(policy.orgDomains.map((domain) => domain.toLowerCase()));
  const from = address(item.from);
  if (!item.id || !item.conversationId || item.isDraft !== false || from === mailbox) {
    throw new OutlookPolicyError('ineligible-message');
  }
  const recipients = [...item.toRecipients, ...item.ccRecipients].map(address);
  if (!recipients.includes(mailbox)) throw new OutlookPolicyError('agent-not-addressed');
  if (
    address(item.sender) !== from ||
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    !orgDomains.has(from.split('@')[1]!) ||
    member.mail.toLowerCase() !== from ||
    member.userType !== 'Member' ||
    member.accountEnabled !== true ||
    !guid.test(member.id)
  ) {
    throw new OutlookPolicyError('unverified-forwarder');
  }
  const headers = (name: string) =>
    item.internetMessageHeaders
      .filter((header) => header.name.toLowerCase() === name)
      .map((header) => header.value.trim().toLowerCase());
  const auth = headers('x-ms-exchange-organization-authas');
  const results = headers('authentication-results');
  // Conflicting or repeated evidence needs review. The tenant must qualify its
  // Exchange header firewall and authenticated-internal delivery rule before activation.
  if (
    auth.length !== 1 ||
    auth[0] !== 'internal' ||
    results.length !== 1 ||
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    !/(?:^|[;\s])compauth=pass\s+reason=1\d\d(?:[;\s]|$)/.test(results[0]!)
  ) {
    throw new OutlookPolicyError('unverified-origin');
  }
  if (
    headers('x-axle-agent-email').length ||
    headers('list-id').length ||
    headers('auto-submitted').some((value) => value !== 'no') ||
    headers('precedence').some((value) => /^(bulk|list|junk|auto_reply)$/.test(value))
  ) {
    throw new OutlookPolicyError('automated-message');
  }
  // Keep text typed separately from authority and routing data throughout the handoff.
  return {
    messageId: item.id,
    conversationId: item.conversationId,
    actor: { kind: 'email-forwarder' as const, objectId: member.id.toLowerCase() },
    from,
    to: item.toRecipients.map(address),
    cc: item.ccRecipients.map(address),
    ...splitNote(item),
  };
}
