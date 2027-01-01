/**
 * Thin Fireflies GraphQL client, bound to a single tenant's creds.
 *
 * Fireflies exposes a single GraphQL endpoint at https://api.fireflies.ai/graphql
 * authenticated with `Authorization: Bearer <apiKey>`.
 *
 * Every call is bound to ONE tenant's creds (passed by the resolver). There is
 * no ambient/default key.
 *
 * Rate limits (per Fireflies docs): Free 50/day, Pro 500/day, Business/Ent
 * 60/min. Brightwire is Pro -> single-fetch (webhook-driven) usage only; do NOT
 * poll or bulk-backfill from here.
 */
import type { TenantCreds } from './tenants.js';

const FIREFLIES_URL = process.env.FIREFLIES_API_URL ?? 'https://api.fireflies.ai/graphql';
const TIMEOUT_MS = 20000;

async function gql(
  creds: TenantCreds,
  query: string,
  variables: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    let attempt = 0;
    const maxAttempts = 3;
    while (true) {
      attempt++;
      const res = await fetch(FIREFLIES_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${creds.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ query, variables }),
        signal: ctrl.signal,
      });
      if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        const ra = parseInt(res.headers.get('retry-after') ?? '0', 10);
        const waitMs = ra > 0 ? ra * 1000 : Math.min(4000, 400 * 2 ** (attempt - 1));
        console.warn(
          `[${creds.slug}] Fireflies ${res.status}, backoff ${waitMs}ms (attempt ${attempt})`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Fireflies HTTP ${res.status} (${creds.slug}): ${text.slice(0, 300)}`);
      }
      const json = text ? JSON.parse(text) : {};
      if (json.errors?.length) {
        throw new Error(
          `Fireflies GraphQL error (${creds.slug}): ${JSON.stringify(json.errors).slice(0, 300)}`,
        );
      }
      return json.data ?? {};
    }
  } finally {
    clearTimeout(t);
  }
}

const LIST_QUERY = `
query Transcripts($fromDate: DateTime, $toDate: DateTime, $limit: Int, $skip: Int, $participants: [String!], $hostEmail: String) {
  transcripts(fromDate: $fromDate, toDate: $toDate, limit: $limit, skip: $skip, participants: $participants, host_email: $hostEmail) {
    id
    title
    date
    duration
    host_email
    participants
    transcript_url
  }
}`;

const LIST_QUERY_SCOPE = `
query Transcripts($fromDate: DateTime, $toDate: DateTime, $limit: Int, $skip: Int, $participants: [String!], $hostEmail: String) {
  transcripts(fromDate: $fromDate, toDate: $toDate, limit: $limit, skip: $skip, participants: $participants, host_email: $hostEmail) {
    id
    title
    date
    duration
    host_email
    organizer_email
    participants
    meeting_attendees { displayName email name }
    transcript_url
  }
}`;

const SUMMARY_FIELDS = `
    id
    title
    date
    duration
    host_email
    organizer_email
    participants
    transcript_url
    meeting_attendees { displayName email name }
    summary {
      overview
      short_summary
      action_items
      keywords
      topics_discussed
      bullet_gist
      meeting_type
    }`;

const SENTENCE_FIELDS = `
    sentences {
      index
      speaker_name
      speaker_id
      text
      raw_text
      start_time
      end_time
    }`;

const GET_QUERY_SUMMARY = `
query Transcript($id: String!) {
  transcript(id: $id) {
${SUMMARY_FIELDS}
  }
}`;

const GET_QUERY_SCOPE = `
query Transcript($id: String!) {
  transcript(id: $id) {
    id
    host_email
    organizer_email
    participants
    meeting_attendees { displayName email name }
  }
}`;

const GET_QUERY_FULL = `
query Transcript($id: String!) {
  transcript(id: $id) {
${SUMMARY_FIELDS}
${SENTENCE_FIELDS}
  }
}`;

export interface ListOpts {
  fromDate?: string;
  toDate?: string;
  limit?: number;
  skip?: number;
  participants?: string[];
  hostEmail?: string;
}

export async function listTranscripts(
  creds: TenantCreds,
  opts: ListOpts & { personScope?: boolean } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const data = await gql(creds, opts.personScope ? LIST_QUERY_SCOPE : LIST_QUERY, {
    fromDate: opts.fromDate,
    toDate: opts.toDate,
    limit: Math.min(opts.limit ?? 10, 50),
    skip: opts.skip,
    participants: opts.participants,
    hostEmail: opts.hostEmail,
  });
  return Array.isArray(data?.transcripts) ? data.transcripts : [];
}

export interface GetTranscriptOpts {
  /** When true (default), request speaker-attributed sentences[] from Fireflies. */
  includeSentences?: boolean;
}

export async function getTranscript(
  creds: TenantCreds,
  id: string,
  opts: GetTranscriptOpts = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const includeSentences = opts.includeSentences !== false;
  const query = includeSentences ? GET_QUERY_FULL : GET_QUERY_SUMMARY;
  const data = await gql(creds, query, { id });
  return data?.transcript ?? null;
}

/** Membership fields only, used under personScope=enforce before any transcript content is fetched. */
export async function getTranscriptScope(
  creds: TenantCreds,
  id: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await gql(creds, GET_QUERY_SCOPE, { id });
  return data?.transcript ?? null;
}

/** Liveness check against the tenant's Fireflies (cheap single-row call). */
export async function pingTenant(creds: TenantCreds): Promise<boolean> {
  try {
    await gql(creds, `query { transcripts(limit: 1) { id } }`, {});
    return true;
  } catch {
    return false;
  }
}
