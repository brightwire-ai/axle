/**
 * Normalized message payload posted to the tenant gateway hooks endpoint.
 */

import { type AttachmentRecord, messageIdHash } from './attachments.js';
import {
  type FormFields,
  fieldString,
  type HeaderMap,
  parseAddress,
  parseAddressList,
} from './headers.js';

export interface EmailPayload {
  id: string;
  channel: 'email';
  tenant: string;
  receivedAt: string;
  recipient: string;
  from: { address: string; name: string };
  sender: string;
  to: string[];
  cc: string[];
  subject: string;
  date: string | null;
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  text: string;
  textTruncated: boolean;
  attachments: AttachmentRecord[];
  storageUrl: string | null;
}

export interface Envelope {
  recipient: string;
  from: { address: string; name: string };
  sender: string;
  messageId: string;
  msgHash: string;
}

/** Sender/recipient/message-id identity used by guards, audit and the payload id. */
export function envelopeOf(fields: FormFields, headers: HeaderMap, recipient: string): Envelope {
  const from = parseAddress(fieldString(fields, 'from') ?? headers.get('From')) ?? {
    address: '',
    name: '',
  };
  const sender =
    parseAddress(fieldString(fields, 'sender') ?? headers.get('Sender'))?.address ?? from.address;
  const messageId =
    (headers.get('Message-Id') ?? fieldString(fields, 'Message-Id') ?? '').trim() ||
    `<missing-${fieldString(fields, 'token') ?? ''}>`;
  return { recipient, from, sender, messageId, msgHash: messageIdHash(messageId, recipient) };
}

export function buildPayload(opts: {
  fields: FormFields;
  headers: HeaderMap;
  envelope: Envelope;
  tenant: string;
  now: Date;
  maxTextChars: number;
  attachments: AttachmentRecord[];
}): EmailPayload {
  const { fields, headers, envelope: e } = opts;
  const rawText = fieldString(fields, 'stripped-text') || fieldString(fields, 'body-plain') || '';
  const textTruncated = rawText.length > opts.maxTextChars;
  const text = textTruncated ? rawText.slice(0, opts.maxTextChars) : rawText;
  const refs = (headers.get('References') ?? '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return {
    id: e.msgHash.slice(0, 24),
    channel: 'email',
    tenant: opts.tenant,
    receivedAt: opts.now.toISOString(),
    recipient: e.recipient,
    from: e.from,
    sender: e.sender,
    to: parseAddressList(headers.get('To') ?? fieldString(fields, 'To')),
    cc: parseAddressList(headers.get('Cc') ?? fieldString(fields, 'Cc')),
    subject: fieldString(fields, 'subject') ?? headers.get('Subject') ?? '',
    date: headers.get('Date') ?? null,
    messageId: e.messageId,
    inReplyTo: headers.get('In-Reply-To') ?? null,
    references: refs,
    text,
    textTruncated,
    attachments: opts.attachments,
    storageUrl: fieldString(fields, 'message-url') ?? null,
  };
}
