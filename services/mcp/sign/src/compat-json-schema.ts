/**
 * Rewrite Zod 4 JSON Schema so published MCP tool inputs stay compatible with
 * the Zod 3 / zod-to-json-schema wire shape.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';

const MAX_SAFE_INTEGER = 9007199254740991;
const MIN_SAFE_INTEGER = -9007199254740991;
const EMPTY_OBJECT_JSON_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

export function compatPublishedSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => compatPublishedSchema(item));
  if (!value || typeof value !== 'object') return value;
  const input = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(input)) {
    if (key === 'propertyNames') continue;
    if (key === 'maximum' && child === MAX_SAFE_INTEGER) continue;
    if (key === 'minimum' && child === MIN_SAFE_INTEGER) continue;
    if (key === 'pattern' && input.format === 'email') continue;
    out[key] = compatPublishedSchema(child);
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
  return out;
}

export function publishedToolSchemas(mcp: McpServer): Record<string, unknown> {
  const tools = (mcp as unknown as { _registeredTools?: Record<string, { inputSchema?: unknown }> })
    ._registeredTools;
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(tools ?? {}).sort()) {
    const tool = tools?.[name];
    const obj = normalizeObjectSchema(tool?.inputSchema as never);
    const raw = obj
      ? toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'input' })
      : EMPTY_OBJECT_JSON_SCHEMA;
    out[name] = compatPublishedSchema(raw);
  }
  return out;
}

export function publishCompatToolSchemas(mcp: McpServer): void {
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
      const entry = tool as { inputSchema?: unknown };
      if (!entry.inputSchema) return tool;
      return { ...entry, inputSchema: compatPublishedSchema(entry.inputSchema) };
    }),
  };
}
