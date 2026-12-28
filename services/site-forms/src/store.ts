/**
 * Store and mail are interfaces. This service does not talk to Twenty, the
 * docs bucket, Planka, or Graph. SF2b wires the implementations.
 */
import type { SubmissionFields } from './validate.js';

export interface StoredSubmission extends SubmissionFields {
  id: string;
  tenant: string;
  form: string;
  receivedAt: string;
  store: 'twenty' | 'bucket';
}

export interface MailRequest extends SubmissionFields {
  id: string;
  tenant: string;
  form: string;
  mailbox: string;
  replyTo: string;
}

export interface Store {
  put(record: StoredSubmission): Promise<void>;
}

export interface Mailer {
  send(request: MailRequest): Promise<'sent' | 'failed'>;
}

/** Fail closed: a submission is not acknowledged when nothing can store it. */
export class UnconfiguredStore implements Store {
  async put(): Promise<void> {
    throw new Error('store not configured');
  }
}

/** A mail outage must not fail the HTTP response after the store succeeds. */
export class UnconfiguredMailer implements Mailer {
  async send(): Promise<'sent' | 'failed'> {
    return 'failed';
  }
}
