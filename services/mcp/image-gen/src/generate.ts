import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';

export const input = z
  .object({
    prompt: z.string().trim().min(1).max(12000),
    format: z.enum(['png', 'jpeg']).default('png'),
    aspect: z.enum(['16:9', '1:1', '9:16']).optional(),
    size: z.enum(['1536x864', '1024x1024', '864x1536']).optional(),
  })
  .strict();
export type Headers = Record<string, string>;
export type Config = { proxyUrl: string; key: string; handoffs: Record<string, string> };
const sizes = { '16:9': '1536x864', '1:1': '1024x1024', '9:16': '864x1536' };
const MAX_BYTES = 10 * 1024 * 1024;

// Do not propagate upstream bodies, URLs, prompts, image data or fetch error messages.
export class ImageError extends Error {}
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function boundedJson(response: Response, max = 16 * 1024 * 1024): Promise<any> {
  if (!response.ok) throw new ImageError(`Image service request failed (HTTP ${response.status})`);
  const reader = response.body?.getReader();
  if (!reader) throw new ImageError('Image service returned no body');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const r = await reader.read();
      if (r.done) break;
      length += r.value.length;
      if (length > max) throw new ImageError('Image service response too large');
      chunks.push(r.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function generate(
  raw: unknown,
  identity: { slug: string; persona: string | null },
  headers: Headers,
  cfg: Config,
  fetchImpl: typeof fetch = fetch,
) {
  const args = input.parse(raw);
  const endpoint = cfg.handoffs[identity.slug];
  if (!identity.persona || !endpoint || !cfg.key)
    throw new ImageError('Image generation is not configured for this tenant/persona');
  const size = args.size ?? sizes[args.aspect ?? '16:9'];
  if (args.aspect && sizes[args.aspect] !== size) throw new ImageError('size and aspect disagree');
  const [width, height] = size.split('x').map(Number) as [number, number];
  const response = await fetchImpl(
    `${cfg.proxyUrl.replace(/\/$/, '').replace(/\/v1$/, '')}/v1/images/generations`,
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(100_000),
      headers: {
        authorization: `Bearer ${cfg.key}`,
        'content-type': 'application/json',
        'x-litellm-end-user-id': `agent:${identity.persona}`,
      },
      body: JSON.stringify({
        model: 'image',
        prompt: args.prompt,
        n: 1,
        size,
        output_format: args.format,
        user: `agent:${identity.persona}`,
        metadata: { tags: [`tenant:${identity.slug}`, `agent:${identity.persona}`] },
        litellm_metadata: {
          tags: [`tenant:${identity.slug}`, `agent:${identity.persona}`],
          end_user: `agent:${identity.persona}`,
        },
      }),
    },
  );
  const result = await boundedJson(response);
  const encoded = result?.data?.[0]?.b64_json;
  if (
    typeof encoded !== 'string' ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
    encoded.length > Math.ceil(MAX_BYTES / 3) * 4
  )
    throw new ImageError('Proxy returned no valid bounded image');
  // Never follow an upstream URL: only the proxy's inline payload is accepted.
  const bytes = Buffer.from(encoded, 'base64');
  const metadata = await sharp(bytes, { limitInputPixels: 16_777_216 }).metadata();
  if (!['png', 'jpeg'].includes(metadata.format ?? '') || (metadata.pages ?? 1) > 1)
    throw new ImageError('Proxy returned an unsupported image');
  // Guarantee the advertised aspect and actual encoding even when the model rounds dimensions.
  const image = await sharp(bytes, { limitInputPixels: 16_777_216 })
    .rotate()
    .resize(width, height, { fit: 'cover' })
    .toFormat(args.format)
    .toBuffer();
  if (image.length > MAX_BYTES) throw new ImageError('Generated file is too large');
  const filename = `generated-${randomUUID()}.${args.format}`;
  const sha256 = createHash('sha256').update(image).digest('hex');
  const handoff = await fetchImpl(`${endpoint.replace(/\/$/, '')}/image-artifact`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      filename,
      format: args.format,
      width,
      height,
      sha256,
      data: image.toString('base64'),
    }),
  });
  const saved = await boundedJson(handoff, 4096);
  if (
    saved.path !== `site/media/${filename}` ||
    saved.size !== image.length ||
    saved.sha256 !== sha256
  )
    throw new ImageError('File handoff did not confirm the generated file');
  return { ...saved, width, height, format: args.format, model: 'image' };
}
