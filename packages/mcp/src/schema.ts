// packages/mcp/src/schema.ts
import type { Tool } from "@helm/core";
import type { McpToolDef, McpToolContent } from "./types.js";
import type { McpClient } from "./client.js";

function formatErrorContent(content: McpToolContent[]): string {
  const joined = content
    .map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
    .join("\n");
  return joined.startsWith("Error:") ? joined : `Error: ${joined}`;
}

export function formatMcpContent(content: McpToolContent[], isError = false): string {
  if (isError) {
    return formatErrorContent(content);
  }
  return content
    .map((c) => {
      switch (c.type) {
        case "text":
          return c.text;
        case "image":
          return `[image: ${c.mimeType}, ${c.data.length} base64 chars]`;
        case "resource":
          if (c.resource.text !== undefined) return c.resource.text;
          if (c.resource.blob !== undefined) {
            return `[resource blob: ${c.resource.uri}, ${c.resource.blob.length} base64 chars]`;
          }
          return c.resource.uri;
        default:
          return JSON.stringify(c);
      }
    })
    .join("\n");
}

/**
 * Convert an MCP tool definition + backing client into a Helm Tool.
 */
export function mcpToolToHelmTool(
  mcpTool: McpToolDef,
  client: McpClient,
  riskLevel: Tool["riskLevel"] = undefined,
  options?: { name?: string; description?: string },
): Tool {
  const rawSchema = (mcpTool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>;
  const parameters = normaliseSchema(rawSchema);

  return {
    name: options?.name ?? mcpTool.name,
    description: options?.description ?? mcpTool.description ?? mcpTool.name,
    parameters,
    riskLevel,
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      if (signal?.aborted) {
        return "Error: aborted";
      }
      const result = await client.callTool(mcpTool.name, args, signal);
      return formatMcpContent(result.content, result.isError);
    },
  };
}

/**
 * Schema type names used by MCP servers.
 * Subset of JSON Schema types that Helm's provider can meaningfully
 * describe in a function definition.
 */
const SUPPORTED_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
]);

/**
 * Normalise an MCP inputSchema so its properties only use type names
 * the LLM provider can handle (string/number/integer/boolean/object/array),
 * while preserving $defs, definitions, additionalProperties, enum, const, etc.
 */
export function normaliseSchema(
  schema: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  if (seen.has(schema)) return { type: "object" };
  seen.add(schema);

  const out: Record<string, unknown> = { ...schema };

  if (typeof out.type === "string" && !SUPPORTED_TYPES.has(out.type)) {
    out.type = "string";
  } else if (Array.isArray(out.type)) {
    const firstSupported = out.type.find(
      (t): t is string => typeof t === "string" && SUPPORTED_TYPES.has(t),
    );
    out.type = firstSupported ?? "string";
  }

  if (out.properties && typeof out.properties === "object" && !Array.isArray(out.properties)) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(out.properties as Record<string, unknown>)) {
      props[k] =
        v && typeof v === "object" && !Array.isArray(v)
          ? normaliseSchema(v as Record<string, unknown>, seen)
          : v;
    }
    out.properties = props;
  }

  if (out.items && typeof out.items === "object" && !Array.isArray(out.items)) {
    out.items = normaliseSchema(out.items as Record<string, unknown>, seen);
  }

  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(out[key])) {
      out[key] = (out[key] as unknown[]).map((entry) =>
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? normaliseSchema(entry as Record<string, unknown>, seen)
          : entry,
      );
    }
  }

  for (const defsKey of ["$defs", "definitions"] as const) {
    if (out[defsKey] && typeof out[defsKey] === "object" && !Array.isArray(out[defsKey])) {
      const defs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(out[defsKey] as Record<string, unknown>)) {
        defs[k] =
          v && typeof v === "object" && !Array.isArray(v)
            ? normaliseSchema(v as Record<string, unknown>, seen)
            : v;
      }
      out[defsKey] = defs;
    }
  }

  if (
    out.additionalProperties &&
    typeof out.additionalProperties === "object" &&
    !Array.isArray(out.additionalProperties)
  ) {
    out.additionalProperties = normaliseSchema(
      out.additionalProperties as Record<string, unknown>,
      seen,
    );
  }

  return out;
}
