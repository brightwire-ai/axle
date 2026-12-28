// Object URLs (plan unit A3): one form for every object, bucket value and bucket template in Axle.
//   gs://<bucket>/<key>                 Cloud Storage
//   az://<account>/<container>/<key>    Azure Blob Storage (Entra-authenticated, no shared keys)
// A value without a scheme is a bare GCS bucket name (the form every chart and env var used before A3), so
// GCP configuration keeps working unchanged. Pure, no dependencies. Canonical copy: tools/objects/node/url.js;
// every service copy is byte-identical (tools/objects/test.sh).

export const OBJECT_SCHEMES = Object.freeze({ gs: 'gcp', az: 'azure' });

// Lenient on length (GCS itself enforces 3-63, or 222 with dots) so short test fixtures stay valid.
const GCS_BUCKET_RE = /^[a-z0-9](?:[a-z0-9._-]{0,220}[a-z0-9])?$/;
const AZ_ACCOUNT_RE = /^[a-z0-9]{3,24}$/;
const AZ_CONTAINER_RE = /^(?=.{3,63}$)[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9]))*$/;
// Templates keep {placeholders} (e.g. {slug}) until they are filled; validation runs on the filled value.
const PLACEHOLDER_RE = /\{[a-zA-Z]+\}/;

export class ObjectUrlError extends Error {}

/**
 * Parses an object URL or a bare GCS bucket name into
 * { scheme, provider, bucket, account, container, key, root }. `bucket` is the GCS bucket or the Azure container;
 * `root` is the URL without the key (gs://b or az://a/c); `key` has no leading slash ('' for a root).
 * Placeholders such as {slug} are accepted in names (templates) and only checked once filled.
 */
export function parseObjectUrl(value) {
  const s = String(value ?? '').trim();
  if (!s) throw new ObjectUrlError('object url: empty value');
  const m = /^([a-z]+):\/\/(.*)$/.exec(s);
  if (!m) {
    if (s.includes('/'))
      throw new ObjectUrlError(`object url: ${JSON.stringify(s)} has no scheme (gs:// or az://)`);
    return parseObjectUrl(`gs://${s}`);
  }
  const [, scheme, rest] = m;
  if (!(scheme in OBJECT_SCHEMES))
    throw new ObjectUrlError(`object url: unknown scheme ${scheme}:// (gs:// or az://)`);
  const parts = rest.split('/');
  if (scheme === 'gs') {
    const bucket = parts.shift();
    checkName(bucket, GCS_BUCKET_RE, 'gcs bucket', s);
    const key = parts.join('/');
    return {
      scheme,
      provider: 'gcp',
      bucket,
      account: null,
      container: bucket,
      key,
      root: `gs://${bucket}`,
    };
  }
  const account = parts.shift();
  const container = parts.shift();
  checkName(account, AZ_ACCOUNT_RE, 'storage account', s);
  checkName(container, AZ_CONTAINER_RE, 'blob container', s);
  const key = parts.join('/');
  return {
    scheme,
    provider: 'azure',
    bucket: container,
    account,
    container,
    key,
    root: `az://${account}/${container}`,
  };
}

function checkName(name, re, what, url) {
  if (!name) throw new ObjectUrlError(`object url: ${JSON.stringify(url)} has no ${what}`);
  if (PLACEHOLDER_RE.test(name)) return;
  if (!re.test(name))
    throw new ObjectUrlError(
      `object url: ${JSON.stringify(name)} is not a valid ${what} (${JSON.stringify(url)})`,
    );
}

/** True when the value parses as an object URL (or a bare bucket name). */
export function isObjectUrl(value) {
  try {
    parseObjectUrl(value);
    return true;
  } catch {
    return false;
  }
}

/** Normalised URL string for a value (a bare bucket becomes gs://<bucket>). */
export function toObjectUrl(value) {
  const p = parseObjectUrl(value);
  return p.key ? `${p.root}/${p.key}` : p.root;
}

/** Joins a prefix URL (or bare bucket) with key segments: one slash between parts, none doubled. */
export function joinObjectUrl(base, ...parts) {
  const p = parseObjectUrl(base);
  const segs = [p.key, ...parts.map((x) => String(x ?? ''))]
    .map((x) => x.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  return segs.length ? `${p.root}/${segs.join('/')}` : p.root;
}

/** Fills {name} placeholders in a template URL (e.g. "az://stax1/{slug}-audit") and validates the result. */
export function fillObjectUrl(template, vars = {}) {
  const out = String(template ?? '').replace(/\{([a-zA-Z]+)\}/g, (whole, k) =>
    k in vars ? String(vars[k]) : whole,
  );
  if (PLACEHOLDER_RE.test(out))
    throw new ObjectUrlError(`object url: unfilled placeholder in ${JSON.stringify(out)}`);
  return toObjectUrl(out);
}

/** The key of `url` relative to `prefix` (both object URLs on the same root); null when it is outside. */
export function relativeKey(prefix, url) {
  const a = parseObjectUrl(prefix);
  const b = parseObjectUrl(url);
  if (a.root !== b.root) return null;
  if (!a.key) return b.key;
  const base = a.key.endsWith('/') ? a.key : `${a.key}/`;
  if (b.key === a.key) return '';
  return b.key.startsWith(base) ? b.key.slice(base.length) : null;
}
