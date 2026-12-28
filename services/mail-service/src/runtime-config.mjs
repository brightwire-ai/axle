import { readFile } from 'node:fs/promises';
import pg from 'pg';

export async function databasePool() {
  if (!process.env.DATABASE_URL_FILE)
    throw new Error('Configure DATABASE_URL_FILE with a mounted PostgreSQL connection string');
  const connectionString = (await readFile(process.env.DATABASE_URL_FILE, 'utf8')).trim();
  return new pg.Pool({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  });
}

export function parseBindings(list) {
  if (!Array.isArray(list)) throw new Error('Expected an Outlook binding list');
  const result = new Map();
  for (const item of list) {
    if (
      !item ||
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(item.slug) ||
      result.has(item.slug) ||
      !item.tenantId ||
      !item.mailboxId ||
      !/^system:serviceaccount:[a-z0-9-]+:[a-z0-9.-]+$/.test(item.receiverServiceAccount)
    ) {
      throw new Error('Invalid Outlook intake binding');
    }
    for (const cap of [item.maxTenantPerHour, item.maxSenderPerHour]) {
      if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 1))
        throw new Error('Invalid intake limit');
    }
    result.set(item.slug, item);
  }
  return result;
}
