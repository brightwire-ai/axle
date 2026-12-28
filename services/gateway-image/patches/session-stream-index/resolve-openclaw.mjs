/**
 * Resolve bare specifiers from a side directory so tests can import the
 * pinned OpenClaw dist without writing node_modules into that tree.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const skip = (specifier) =>
  specifier.startsWith('.') ||
  specifier.startsWith('/') ||
  specifier.startsWith('node:') ||
  specifier.startsWith('file:') ||
  specifier.startsWith('data:');

export async function resolve(specifier, context, nextResolve) {
  if (skip(specifier)) return nextResolve(specifier, context);
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    const root = process.env.AXLE_OPENCLAW_DEPS;
    if (!root) throw error;
    const code = error?.code;
    if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
    return nextResolve(specifier, {
      ...context,
      parentURL: pathToFileURL(path.join(root, 'package.json')).href,
    });
  }
}
