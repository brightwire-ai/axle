/**
 * Rewrite Zod 4 JSON Schema so published MCP tool inputs stay compatible with
 * the Zod 3 / zod-to-json-schema wire shape.
 *
 * The shim intercepts McpServer request-handler registration. That path was
 * written against @modelcontextprotocol/sdk 1.32.x.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const MAX_SAFE_INTEGER = 9007199254740991;
const MIN_SAFE_INTEGER = -9007199254740991;
const SUPPORTED_SDK = /^1\.32\.\d+$/;

const SCHEMA_MAP_KEYS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
]);
const SCHEMA_LIST_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const SCHEMA_VALUE_KEYS = new Set([
  'items',
  'additionalItems',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'unevaluatedProperties',
  'unevaluatedItems',
  'additionalProperties',
]);

export function assertSupportedSdkVersion(version: string): void {
  if (!SUPPORTED_SDK.test(version)) {
    throw new Error(
      `compat-json-schema supports @modelcontextprotocol/sdk 1.32.x, found ${version}`,
    );
  }
}

export function installedSdkVersion(): string {
  const require = createRequire(import.meta.url);
  let dir = dirname(require.resolve('@modelcontextprotocol/sdk/server/mcp.js'));
  for (;;) {
    const candidate = join(dir, 'package.json');
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (parsed.name === '@modelcontextprotocol/sdk' && typeof parsed.version === 'string') {
        return parsed.version;
      }
    } catch {
      // Keep walking toward the package root.
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(
        'compat-json-schema could not read the installed @modelcontextprotocol/sdk version',
      );
    }
    dir = parent;
  }
}

export function compatPublishedSchema(value: unknown): unknown {
  return rewriteSchema(value);
}

function rewriteSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => rewriteSchema(item));
  if (!value || typeof value !== 'object') return value;
  const input = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(input)) {
    if (key === 'propertyNames') continue;
    if (key === 'maximum' && child === MAX_SAFE_INTEGER) continue;
    if (key === 'minimum' && child === MIN_SAFE_INTEGER) continue;
    if (key === 'pattern' && input.format === 'email') continue;
    if (SCHEMA_MAP_KEYS.has(key) && child && typeof child === 'object' && !Array.isArray(child)) {
      const mapped: Record<string, unknown> = {};
      for (const [name, schema] of Object.entries(child as Record<string, unknown>)) {
        mapped[name] = rewriteSchema(schema);
      }
      out[key] = mapped;
      continue;
    }
    if (SCHEMA_LIST_KEYS.has(key) || SCHEMA_VALUE_KEYS.has(key)) {
      out[key] = rewriteSchema(child);
      continue;
    }
    out[key] = child;
  }
  if (
    out.type === 'object' &&
    out.properties &&
    typeof out.properties === 'object' &&
    Object.keys(out.properties).length > 0 &&
    out.additionalProperties === undefined
  ) {
    out.additionalProperties = false;
  }
  if (
    out.additionalProperties &&
    typeof out.additionalProperties === 'object' &&
    !Array.isArray(out.additionalProperties) &&
    Object.keys(out.additionalProperties).length === 0 &&
    out.properties &&
    typeof out.properties === 'object' &&
    Object.keys(out.properties).length > 0
  ) {
    out.additionalProperties = true;
  }
  restoreExplicitSafeIntegerBound(out);
  return out;
}

function restoreExplicitSafeIntegerBound(schema: Record<string, unknown>): void {
  // gdrive brand.revision is declared with .max(Number.MAX_SAFE_INTEGER).
  // The rewrite drops that bound with the other safe-integer maxima, then
  // restores it on this one published property.
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return;
  const revision = (properties as Record<string, unknown>).revision;
  if (!revision || typeof revision !== 'object' || Array.isArray(revision)) return;
  const node = revision as Record<string, unknown>;
  if (node.type === 'integer' && node.exclusiveMinimum === 0 && node.maximum === undefined) {
    node.maximum = MAX_SAFE_INTEGER;
  }
}

export function publishCompatToolSchemas(mcp: McpServer): void {
  assertSupportedSdkVersion(installedSdkVersion());
  const registered = (mcp as unknown as { _registeredTools?: Record<string, unknown> })
    ._registeredTools;
  if (registered && Object.keys(registered).length > 0) {
    throw new Error('publishCompatToolSchemas must run before tools are registered');
  }
  const server = mcp.server as unknown as {
    setRequestHandler: (
      schema: unknown,
      handler: (request: unknown, extra: unknown) => unknown,
    ) => void;
  };
  const original = server.setRequestHandler.bind(mcp.server);
  server.setRequestHandler = (schema, handler) => {
    original(schema, async (request, extra) => {
      const result = await handler(request, extra);
      return rewriteToolList(result);
    });
  };
}

function rewriteToolList(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const tools = (result as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return result;
  return {
    ...(result as Record<string, unknown>),
    tools: tools.map((tool) => {
      if (!tool || typeof tool !== 'object') return tool;
      const entry = tool as { inputSchema?: unknown; outputSchema?: unknown };
      const next = { ...entry };
      if (entry.inputSchema) next.inputSchema = compatPublishedSchema(entry.inputSchema);
      if (entry.outputSchema) next.outputSchema = compatPublishedSchema(entry.outputSchema);
      return next;
    }),
  };
}
