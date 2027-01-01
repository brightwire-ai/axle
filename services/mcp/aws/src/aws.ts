/**
 * Thin AWS SDK v3 helpers bound to a single tenant's credentials.
 *
 * Credentials always come from TenantCreds (resolved slug). Callers never
 * supply access keys. Secrets are never logged or returned.
 */

import {
  type ChangeAction,
  type ChangeInfo,
  ChangeResourceRecordSetsCommand,
  GetHostedZoneCommand,
  type HostedZone,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
  type ResourceRecordSet,
  Route53Client,
  type RRType,
} from '@aws-sdk/client-route-53';
import {
  GetCallerIdentityCommand,
  type GetCallerIdentityCommandOutput,
  STSClient,
} from '@aws-sdk/client-sts';
import type { TenantCreds } from './tenants.js';

function awsCredentials(creds: TenantCreds) {
  return {
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
  };
}

export function makeStsClient(creds: TenantCreds): STSClient {
  return new STSClient({
    region: creds.region || 'us-east-1',
    credentials: awsCredentials(creds),
  });
}

export function makeRoute53Client(creds: TenantCreds): Route53Client {
  // Route 53 is a global service; us-east-1 is the conventional endpoint region.
  return new Route53Client({
    region: 'us-east-1',
    credentials: awsCredentials(creds),
  });
}

export type CallerIdentity = {
  account?: string;
  arn?: string;
  userId?: string;
};

/** STS GetCallerIdentity — identity only; never returns secrets. */
export async function stsGetCallerIdentity(creds: TenantCreds): Promise<CallerIdentity> {
  const client = makeStsClient(creds);
  const out: GetCallerIdentityCommandOutput = await client.send(new GetCallerIdentityCommand({}));
  return {
    account: out.Account,
    arn: out.Arn,
    userId: out.UserId,
  };
}

export async function r53GetHostedZone(
  creds: TenantCreds,
  hostedZoneId: string,
): Promise<HostedZone> {
  const client = makeRoute53Client(creds);
  const out = await client.send(new GetHostedZoneCommand({ Id: hostedZoneId }));
  if (!out.HostedZone) {
    throw new Error(`hosted zone '${hostedZoneId}' was not found`);
  }
  return out.HostedZone;
}

export async function r53ListHostedZones(creds: TenantCreds): Promise<HostedZone[]> {
  const client = makeRoute53Client(creds);
  const zones: HostedZone[] = [];
  let Marker: string | undefined;
  do {
    const out = await client.send(new ListHostedZonesCommand({ Marker, MaxItems: 100 }));
    if (out.HostedZones?.length) zones.push(...out.HostedZones);
    Marker = out.IsTruncated ? out.NextMarker : undefined;
  } while (Marker);
  return zones;
}

export async function r53ListResourceRecordSets(
  creds: TenantCreds,
  hostedZoneId: string,
  opts: { startRecordName?: string; startRecordType?: string; maxItems?: number } = {},
): Promise<ResourceRecordSet[]> {
  const client = makeRoute53Client(creds);
  const records: ResourceRecordSet[] = [];
  let StartRecordName = opts.startRecordName;
  let StartRecordType = opts.startRecordType as RRType | undefined;
  let StartRecordIdentifier: string | undefined;
  const pageLimit = opts.maxItems && opts.maxItems > 0 ? opts.maxItems : undefined;
  // If caller wants a bounded list, still paginate until filled or exhausted.
  do {
    const remaining = pageLimit != null ? pageLimit - records.length : undefined;
    const out = await client.send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: hostedZoneId,
        StartRecordName,
        StartRecordType,
        StartRecordIdentifier,
        MaxItems: remaining != null ? Math.min(300, remaining) : 300,
      }),
    );
    if (out.ResourceRecordSets?.length) records.push(...out.ResourceRecordSets);
    if (pageLimit != null && records.length >= pageLimit) {
      return records.slice(0, pageLimit);
    }
    if (!out.IsTruncated) break;
    StartRecordName = out.NextRecordName;
    StartRecordType = out.NextRecordType as RRType | undefined;
    StartRecordIdentifier = out.NextRecordIdentifier;
    // biome-ignore lint/correctness/noConstantCondition: condition is existing control flow
  } while (true);
  return records;
}

export async function r53ChangeResourceRecordSets(
  creds: TenantCreds,
  hostedZoneId: string,
  action: ChangeAction,
  recordSet: ResourceRecordSet,
  comment?: string,
): Promise<ChangeInfo | undefined> {
  const client = makeRoute53Client(creds);
  const out = await client.send(
    new ChangeResourceRecordSetsCommand({
      HostedZoneId: hostedZoneId,
      ChangeBatch: {
        Comment: comment,
        Changes: [{ Action: action, ResourceRecordSet: recordSet }],
      },
    }),
  );
  return out.ChangeInfo;
}

export type { ChangeAction, ChangeInfo, HostedZone, ResourceRecordSet, RRType };
