// packages/mcp/src/schema.ts
import type { Tool } from "@helm/core";
import type { McpToolDef, McpToolContent } from "./types.js";
import type { McpClient } from "./client.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatSingleBlock(c: McpToolContent): string {
  if (!c || typeof c !== "object") {
    return String(c);
  }
  switch (c.type) {
    case "text":
      return typeof c.text === "string" ? c.text : String(c.text ?? "");
    case "image": {
      const len = typeof c.data === "string" ? c.data.length : 0;
      return `[image: ${c.mimeType ?? "unknown"}, ${len} base64 chars]`;
    }
    case "audio": {
      const len = typeof c.data === "string" ? c.data.length : 0;
      return `[audio: ${c.mimeType ?? "unknown"}, ${len} base64 chars]`;
    }
    case "resource": {
      const res = c.resource;
      if (!res || typeof res !== "object") return "[resource]";
      if (res.text !== undefined) return res.text;
      if (res.blob !== undefined) {
        return `[resource blob: ${res.uri}, ${res.blob.length} base64 chars]`;
      }
      return res.uri ?? "[resource]";
    }
    case "resource_link": {
      const label = c.name ? `${c.name} (${c.uri})` : c.uri;
      return `[resource_link: ${label}]`;
    }
    default:
      return safeJsonStringify(c);
  }
}

function formatErrorContent(
  content: McpToolContent[],
  structuredContent?: Record<string, unknown>,
): string {
  const blocks = Array.isArray(content) ? content : [];
  const joined = blocks
    .map((c) => {
      if (c && typeof c === "object") {
        if (c.type === "text") return typeof c.text === "string" ? c.text : String(c.text ?? "");
        if (c.type === "resource" && c.resource?.text !== undefined) return c.resource.text;
        return formatSingleBlock(c);
      }
      return String(c);
    })
    .filter((s) => s.length > 0)
    .join("\n");

  const body =
    joined.length > 0
      ? joined
      : structuredContent !== undefined
        ? safeJsonStringify(structuredContent)
        : "tool execution failed";

  return body.startsWith("Error:") ? body : `Error: ${body}`;
}

export function formatMcpContent(
  content: McpToolContent[],
  isError = false,
  structuredContent?: Record<string, unknown>,
): string {
  if (isError) {
    return formatErrorContent(content, structuredContent);
  }
  const blocks = Array.isArray(content) ? content : [];
  if (blocks.length === 0 && structuredContent !== undefined) {
    return safeJsonStringify(structuredContent);
  }
  return blocks.map(formatSingleBlock).join("\n");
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
  const rawSchema = isPlainObject(mcpTool.inputSchema)
    ? (mcpTool.inputSchema as Record<string, unknown>)
    : { type: "object", properties: {} };
  const parameters = normaliseSchema(rawSchema);

  // LLM providers require top-level tool parameter schemas to be objects with `properties`.
  if (parameters.type !== "object") {
    parameters.type = "object";
  }
  if (!isPlainObject(parameters.properties)) {
    parameters.properties = {};
  }

  return {
    name: options?.name ?? mcpTool.name,
    description: options?.description ?? mcpTool.description ?? mcpTool.name,
    parameters,
    riskLevel,
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      if (signal?.aborted) {
        return "Error: aborted";
      }
      const result = await client.callTool(mcpTool.name, args ?? {}, signal);
      return formatMcpContent(result.content, result.isError, result.structuredContent);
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

function isNullSchema(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  if (
    entry.properties !== undefined ||
    entry.items !== undefined ||
    entry.anyOf !== undefined ||
    entry.oneOf !== undefined ||
    entry.allOf !== undefined
  ) {
    return false;
  }
  if (entry.type === "null") return true;
  if (
    Array.isArray(entry.type) &&
    entry.type.length > 0 &&
    entry.type.every((t) => t === "null")
  ) {
    return true;
  }
  return false;
}

/**
 * Normalise an MCP inputSchema so its properties only use type names
 * the LLM provider can handle (string/number/integer/boolean/object/array),
 * collapsing nullable anyOf/oneOf unions, handling DAGs vs cycles cleanly,
 * and preserving $defs, definitions, additionalProperties, enum, const, default, etc.
 */
export function normaliseSchema(
  schema: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  if (!isPlainObject(schema)) {
    return { type: "object", properties: {} };
  }
  if (seen.has(schema)) return { type: "object" };
  seen.add(schema);

  try {
    const out: Record<string, unknown> = { ...schema };

    // Normalise `type` field
    if (typeof out.type === "string") {
      if (out.type === "null") {
        out.type = "string";
        if (out.nullable === undefined) out.nullable = true;
      } else if (!SUPPORTED_TYPES.has(out.type)) {
        out.type = "string";
      }
    } else if (Array.isArray(out.type)) {
      const includesNull = out.type.includes("null");
      const firstSupported = out.type.find(
        (t): t is string => typeof t === "string" && SUPPORTED_TYPES.has(t),
      );
      out.type = firstSupported ?? "string";
      if (includesNull && out.nullable === undefined) {
        out.nullable = true;
      }
    } else if (out.type !== undefined) {
      // Invalid non-string, non-array `type`
      out.type = "string";
    }

    // Normalise `nullable` if non-boolean
    if (out.nullable !== undefined && typeof out.nullable !== "boolean") {
      delete out.nullable;
    }

    // Normalise `properties`
    if (out.properties !== undefined) {
      if (isPlainObject(out.properties)) {
        const props: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(out.properties)) {
          props[k] = isPlainObject(v)
            ? normaliseSchema(v, seen)
            : typeof v === "boolean"
              ? v
              : { type: "string" };
        }
        out.properties = props;
        if (out.type === undefined) {
          out.type = "object";
        }
      } else {
        out.properties = {};
      }
    } else if (out.type === "object" && out.additionalProperties === undefined) {
      out.properties = {};
    }

    // Normalise `patternProperties`
    if (out.patternProperties !== undefined) {
      if (isPlainObject(out.patternProperties)) {
        const patProps: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(out.patternProperties)) {
          patProps[k] = isPlainObject(v) ? normaliseSchema(v, seen) : { type: "string" };
        }
        out.patternProperties = patProps;
      } else {
        delete out.patternProperties;
      }
    }

    // Normalise `required`
    if (out.required !== undefined) {
      if (Array.isArray(out.required)) {
        out.required = [
          ...new Set(out.required.filter((r): r is string => typeof r === "string")),
        ];
      } else {
        delete out.required;
      }
    }

    // Normalise `items` (object or tuple array) and `prefixItems`
    if (out.items !== undefined) {
      if (isPlainObject(out.items)) {
        out.items = normaliseSchema(out.items, seen);
      } else if (Array.isArray(out.items)) {
        out.items = out.items.map((entry) =>
          isPlainObject(entry) ? normaliseSchema(entry, seen) : { type: "string" },
        );
      } else if (typeof out.items !== "boolean") {
        delete out.items;
      }
    }

    if (out.prefixItems !== undefined) {
      if (Array.isArray(out.prefixItems)) {
        out.prefixItems = out.prefixItems.map((entry) =>
          isPlainObject(entry) ? normaliseSchema(entry, seen) : { type: "string" },
        );
      } else {
        delete out.prefixItems;
      }
    }

    // Normalise `anyOf` / `oneOf` (handling nullable union branches)
    for (const key of ["anyOf", "oneOf"] as const) {
      if (out[key] === undefined) continue;
      if (!Array.isArray(out[key])) {
        delete out[key];
        continue;
      }
      const rawEntries = out[key] as unknown[];
      let hadNullBranch = false;
      const nonNullBranches: Record<string, unknown>[] = [];
      for (const entry of rawEntries) {
        if (isNullSchema(entry)) {
          hadNullBranch = true;
          continue;
        }
        if (isPlainObject(entry)) {
          nonNullBranches.push(normaliseSchema(entry, seen));
        }
      }

      if (hadNullBranch && nonNullBranches.length === 1 && out.type === undefined) {
        // Collapse nullable union like { anyOf: [{ type: "integer" }, { type: "null" }] }
        const [single] = nonNullBranches;
        delete out[key];
        const merged: Record<string, unknown> = { ...single };
        for (const [k, v] of Object.entries(out)) {
          if (v !== undefined) merged[k] = v;
        }
        merged.nullable = true;
        for (const k of Object.keys(out)) delete out[k];
        Object.assign(out, merged);
      } else if (nonNullBranches.length === 0) {
        delete out[key];
        if (out.type === undefined) out.type = "string";
        if (hadNullBranch && out.nullable === undefined) out.nullable = true;
      } else {
        out[key] = nonNullBranches;
        if (hadNullBranch && out.nullable === undefined) out.nullable = true;
      }
    }

    // Normalise `allOf`
    if (out.allOf !== undefined) {
      if (Array.isArray(out.allOf)) {
        const branches = (out.allOf as unknown[])
          .filter(isPlainObject)
          .map((entry) => normaliseSchema(entry, seen));
        if (branches.length > 0) {
          out.allOf = branches;
        } else {
          delete out.allOf;
        }
      } else {
        delete out.allOf;
      }
    }

    // Normalise conditional/negation subschemas
    for (const subKey of ["not", "if", "then", "else"] as const) {
      if (out[subKey] !== undefined) {
        if (isPlainObject(out[subKey])) {
          out[subKey] = normaliseSchema(out[subKey] as Record<string, unknown>, seen);
        } else if (typeof out[subKey] !== "boolean") {
          delete out[subKey];
        }
      }
    }

    // Normalise `$defs` / `definitions`
    for (const defsKey of ["$defs", "definitions"] as const) {
      if (out[defsKey] !== undefined) {
        if (isPlainObject(out[defsKey])) {
          const defs: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(out[defsKey] as Record<string, unknown>)) {
            defs[k] = isPlainObject(v) ? normaliseSchema(v, seen) : v;
          }
          out[defsKey] = defs;
        } else {
          delete out[defsKey];
        }
      }
    }

    // Normalise `additionalProperties`
    if (out.additionalProperties !== undefined) {
      if (isPlainObject(out.additionalProperties)) {
        out.additionalProperties = normaliseSchema(out.additionalProperties, seen);
      } else if (typeof out.additionalProperties !== "boolean") {
        delete out.additionalProperties;
      }
    }

    return out;
  } finally {
    // Delete on unwind so shared non-cyclic sibling references (DAGs) normalize properly.
    seen.delete(schema);
  }
}
