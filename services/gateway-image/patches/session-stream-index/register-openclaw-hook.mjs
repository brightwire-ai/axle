/**
 * Child-process and worker entry so publication workers resolve OpenClaw
 * packages from AXLE_OPENCLAW_DEPS. The parent registers the same hook.
 */
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(
  pathToFileURL(new URL('./resolve-openclaw.mjs', import.meta.url).pathname).href,
  import.meta.url,
);
