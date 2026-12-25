// ── Structured output types & zero-dependency JSON Schema validator ────────

export type ResponseFormatOption =
  | { type: "json_object" }
  | {
      type: "json_schema";
      name: string;
      schema: Record<string, unknown>;
      strict?: boolean;
    };

export interface JsonSchemaValidationResult {
  valid: boolean;
  errors: string[];
}

export type ExtractJsonResult =
  | { ok: true; value: unknown; raw: string }
  | { ok: false; error: string };

const MAX_SCHEMA_DEPTH = 32;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
      if (!deepEqual(recA[key], recB[key], depth + 1)) return false;
    }
    return true;
  }
  return false;
}

function matchesSingleType(data: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "null":
      return data === null;
    case "boolean":
      return typeof data === "boolean";
    case "string":
      return typeof data === "string";
    case "number":
      return typeof data === "number" && Number.isFinite(data);
    case "integer":
      return typeof data === "number" && Number.isFinite(data) && Number.isInteger(data);
    case "array":
      return Array.isArray(data);
    case "object":
      return isPlainObject(data);
    default:
      return false;
  }
}

function describeRuntimeType(data: unknown): string {
  if (data === null) return "null";
  if (Array.isArray(data)) return "array";
  if (typeof data === "number" && !Number.isFinite(data)) return String(data);
  return typeof data;
}

function unicodeLength(str: string): number {
  let count = 0;
  for (const _cp of str) {
    count++;
  }
  return count;
}

function validateNode(
  data: unknown,
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  errors: string[],
): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    errors.push(`${path}: maximum schema validation depth (${MAX_SCHEMA_DEPTH}) exceeded`);
    return;
  }

  // `const`
  if ("const" in schema) {
    if (!deepEqual(data, schema.const)) {
      errors.push(`${path}: expected constant value ${JSON.stringify(schema.const)}`);
    }
  }

  // `enum`
  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((candidate) => deepEqual(data, candidate));
    if (!matched) {
      errors.push(`${path}: value must be one of ${JSON.stringify(schema.enum)}`);
    }
  }

  // `type` (string or union array of strings)
  if (typeof schema.type === "string") {
    if (!matchesSingleType(data, schema.type)) {
      errors.push(`${path}: expected type "${schema.type}", got ${describeRuntimeType(data)}`);
      return;
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type.filter((t): t is string => typeof t === "string");
    if (allowed.length > 0 && !allowed.some((t) => matchesSingleType(data, t))) {
      errors.push(
        `${path}: expected type in [${allowed.join(", ")}], got ${describeRuntimeType(data)}`,
      );
      return;
    }
  }

  // String constraints
  if (typeof data === "string") {
    const len = unicodeLength(data);
    if (typeof schema.minLength === "number" && len < schema.minLength) {
      errors.push(`${path}: string length ${len} is less than minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && len > schema.maxLength) {
      errors.push(`${path}: string length ${len} exceeds maxLength ${schema.maxLength}`);
    }
  }

  // Number / integer constraints
  if (typeof data === "number" && Number.isFinite(data)) {
    if (typeof schema.minimum === "number" && data < schema.minimum) {
      errors.push(`${path}: value ${data} is less than minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && data > schema.maximum) {
      errors.push(`${path}: value ${data} exceeds maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && data <= schema.exclusiveMinimum) {
      errors.push(
        `${path}: value ${data} must be greater than exclusiveMinimum ${schema.exclusiveMinimum}`,
      );
    }
    if (typeof schema.exclusiveMaximum === "number" && data >= schema.exclusiveMaximum) {
      errors.push(
        `${path}: value ${data} must be less than exclusiveMaximum ${schema.exclusiveMaximum}`,
      );
    }
  }

  // Array constraints
  if (Array.isArray(data)) {
    if (typeof schema.minItems === "number" && data.length < schema.minItems) {
      errors.push(`${path}: array length ${data.length} is less than minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && data.length > schema.maxItems) {
      errors.push(`${path}: array length ${data.length} exceeds maxItems ${schema.maxItems}`);
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < data.length; i++) {
        validateNode(data[i], schema.items, `${path}[${i}]`, depth + 1, errors);
      }
    } else if (Array.isArray(schema.items)) {
      for (let i = 0; i < Math.min(data.length, schema.items.length); i++) {
        const itemSchema = schema.items[i];
        if (isPlainObject(itemSchema)) {
          validateNode(data[i], itemSchema, `${path}[${i}]`, depth + 1, errors);
        }
      }
    }
  }

  // Object constraints
  if (isPlainObject(data)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !Object.prototype.hasOwnProperty.call(data, reqKey)) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }

    const props = isPlainObject(schema.properties) ? schema.properties : undefined;
    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (
          Object.prototype.hasOwnProperty.call(data, key) &&
          isPlainObject(propSchema)
        ) {
          validateNode(data[key], propSchema, `${path}.${key}`, depth + 1, errors);
        }
      }
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(data)) {
        if (!props || !Object.prototype.hasOwnProperty.call(props, key)) {
          errors.push(`${path}: additional property "${key}" is not allowed`);
        }
      }
    } else if (isPlainObject(schema.additionalProperties)) {
      for (const key of Object.keys(data)) {
        if (!props || !Object.prototype.hasOwnProperty.call(props, key)) {
          validateNode(
            data[key],
            schema.additionalProperties,
            `${path}.${key}`,
            depth + 1,
            errors,
          );
        }
      }
    }
  }

  // Combinators: `anyOf`
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    let matchedAny = false;
    for (const sub of schema.anyOf) {
      if (!isPlainObject(sub)) continue;
      const subErrors: string[] = [];
      validateNode(data, sub, path, depth + 1, subErrors);
      if (subErrors.length === 0) {
        matchedAny = true;
        break;
      }
    }
    if (!matchedAny) {
      errors.push(`${path}: value does not match any schema in anyOf`);
    }
  }

  // Combinators: `oneOf`
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matchCount = 0;
    for (const sub of schema.oneOf) {
      if (!isPlainObject(sub)) continue;
      const subErrors: string[] = [];
      validateNode(data, sub, path, depth + 1, subErrors);
      if (subErrors.length === 0) {
        matchCount++;
      }
    }
    if (matchCount !== 1) {
      errors.push(
        `${path}: value matched ${matchCount} schemas in oneOf (expected exactly 1)`,
      );
    }
  }
}

/**
 * Lightweight zero-dependency JSON Schema validator supporting:
 * `type` (single & union arrays, incl. `integer`), `required`, `properties`,
 * `additionalProperties`, `items`, `enum`, `const`, `minLength`/`maxLength`,
 * `minimum`/`maximum`, `minItems`/`maxItems`, `anyOf`/`oneOf`, and depth capping
 * against cyclic schemas.
 */
export function validateJsonSchema(
  data: unknown,
  schema: Record<string, unknown>,
  path = "$",
): JsonSchemaValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(schema)) {
    return { valid: false, errors: [`${path}: schema must be a plain object`] };
  }
  validateNode(data, schema, path, 0, errors);
  return { valid: errors.length === 0, errors };
}

// ── JSON extraction from model text ────────────────────────────────────────

function tryParseJson(raw: string): ExtractJsonResult | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return { ok: true, value, raw: trimmed };
  } catch {
    return null;
  }
}

/** Find the first balanced top-level `{...}` or `[...]` block in prose text. */
function findBalancedJsonSlice(text: string): string | null {
  for (let start = 0; start < text.length; start++) {
    const open = text[start];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          if (tryParseJson(candidate)) {
            return candidate;
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Extract and parse JSON from raw model text.
 * Supports bare JSON, ```json / ``` fenced blocks (even surrounded by prose),
 * and balanced `{...}` / `[...]` JSON embedded in prose.
 */
export function extractJsonFromText(text: string): ExtractJsonResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, error: "Empty input text" };
  }

  // 1. Direct JSON parse
  const direct = tryParseJson(trimmed);
  if (direct) return direct;

  // 2. Markdown fenced blocks (prefer explicit ```json fences first)
  const fenceRe = /```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  const jsonFences: string[] = [];
  const otherFences: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    const lang = (match[1] ?? "").toLowerCase();
    const body = match[2] ?? "";
    if (lang === "json" || lang === "jsonc") {
      jsonFences.push(body);
    } else {
      otherFences.push(body);
    }
  }
  for (const body of [...jsonFences, ...otherFences]) {
    const parsed = tryParseJson(body);
    if (parsed) return parsed;
  }

  // 3. Balanced top-level JSON object/array embedded in surrounding text
  const embedded = findBalancedJsonSlice(trimmed);
  if (embedded) {
    const parsed = tryParseJson(embedded);
    if (parsed) return parsed;
  }

  return { ok: false, error: "Could not extract valid JSON from text" };
}
