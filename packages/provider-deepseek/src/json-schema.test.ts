import { describe, it, expect } from "vitest";
import { validateJsonSchema, extractJsonFromText } from "./json-schema.js";

describe("validateJsonSchema", () => {
  it("validates primitive types, integer vs float, non-finite numbers, and union type arrays", () => {
    expect(validateJsonSchema("hello", { type: "string" }).valid).toBe(true);
    expect(validateJsonSchema(42, { type: "integer" }).valid).toBe(true);
    expect(validateJsonSchema(3.14, { type: "number" }).valid).toBe(true);
    expect(validateJsonSchema(3.14, { type: "integer" }).valid).toBe(false);
    expect(validateJsonSchema(NaN, { type: "number" }).valid).toBe(false);
    expect(validateJsonSchema(Infinity, { type: "number" }).valid).toBe(false);
    expect(validateJsonSchema(true, { type: "boolean" }).valid).toBe(true);
    expect(validateJsonSchema(null, { type: "null" }).valid).toBe(true);
    expect(validateJsonSchema(null, { type: "object" }).valid).toBe(false);
    expect(validateJsonSchema([], { type: "object" }).valid).toBe(false);
    expect(validateJsonSchema([], { type: "array" }).valid).toBe(true);

    const nullableString = { type: ["string", "null"] };
    expect(validateJsonSchema("ok", nullableString).valid).toBe(true);
    expect(validateJsonSchema(null, nullableString).valid).toBe(true);
    expect(validateJsonSchema(123, nullableString).valid).toBe(false);
  });

  it("validates object required, properties, additionalProperties (false & sub-schema), and ignores Object.prototype keys", () => {
    const schema = {
      type: "object",
      required: ["name", "age"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 10 },
        age: { type: "integer", minimum: 0, maximum: 150 },
      },
      additionalProperties: false,
    };

    expect(validateJsonSchema({ name: "Ada", age: 36 }, schema).valid).toBe(true);

    const missing = validateJsonSchema({ name: "Ada" }, schema);
    expect(missing.valid).toBe(false);
    expect(missing.errors[0]).toContain('missing required property "age"');

    const extra = validateJsonSchema({ name: "Ada", age: 36, extra: true }, schema);
    expect(extra.valid).toBe(false);
    expect(extra.errors[0]).toContain('additional property "extra"');

    // Prototype keys must not satisfy `required`
    const protoCheck = validateJsonSchema({}, { type: "object", required: ["toString"] });
    expect(protoCheck.valid).toBe(false);

    // Sub-schema additionalProperties
    const dictSchema = {
      type: "object",
      properties: { id: { type: "string" } },
      additionalProperties: { type: "number", minimum: 0 },
    };
    expect(validateJsonSchema({ id: "x", score: 10 }, dictSchema).valid).toBe(true);
    const badDict = validateJsonSchema({ id: "x", score: -1 }, dictSchema);
    expect(badDict.valid).toBe(false);
    expect(badDict.errors[0]).toContain("$.score");
  });

  it("validates string length (Unicode-aware), numeric bounds, array items, minItems, and maxItems", () => {
    expect(validateJsonSchema("🚀", { type: "string", minLength: 1, maxLength: 1 }).valid).toBe(true);
    expect(validateJsonSchema("ab", { type: "string", maxLength: 1 }).valid).toBe(false);
    expect(validateJsonSchema(5, { type: "number", exclusiveMinimum: 5 }).valid).toBe(false);
    expect(validateJsonSchema(5.1, { type: "number", exclusiveMinimum: 5, exclusiveMaximum: 6 }).valid).toBe(true);

    const listSchema = {
      type: "array",
      minItems: 1,
      maxItems: 3,
      items: { type: "integer", minimum: 1 },
    };
    expect(validateJsonSchema([1, 2], listSchema).valid).toBe(true);
    expect(validateJsonSchema([], listSchema).valid).toBe(false);
    expect(validateJsonSchema([1, 2, 3, 4], listSchema).valid).toBe(false);
    const badElem = validateJsonSchema([1, 0], listSchema);
    expect(badElem.valid).toBe(false);
    expect(badElem.errors[0]).toContain("$[1]");

    // Tuple items
    const tupleSchema = {
      type: "array",
      items: [{ type: "string" }, { type: "integer" }],
    };
    expect(validateJsonSchema(["a", 1], tupleSchema).valid).toBe(true);
    expect(validateJsonSchema(["a", "nope"], tupleSchema).valid).toBe(false);
  });

  it("validates enum, const, anyOf, and oneOf (including deep equality)", () => {
    expect(validateJsonSchema("red", { enum: ["red", "green", "blue"] }).valid).toBe(true);
    expect(validateJsonSchema("yellow", { enum: ["red", "green", "blue"] }).valid).toBe(false);
    expect(validateJsonSchema({ a: [1, 2] }, { const: { a: [1, 2] } }).valid).toBe(true);
    expect(validateJsonSchema({ a: [1, 3] }, { const: { a: [1, 2] } }).valid).toBe(false);

    const anyOfSchema = {
      anyOf: [{ type: "string", minLength: 3 }, { type: "integer", minimum: 10 }],
    };
    expect(validateJsonSchema("hello", anyOfSchema).valid).toBe(true);
    expect(validateJsonSchema(15, anyOfSchema).valid).toBe(true);
    expect(validateJsonSchema("hi", anyOfSchema).valid).toBe(false);

    const oneOfSchema = {
      oneOf: [
        { type: "number", minimum: 0 },
        { type: "number", maximum: 10 },
      ],
    };
    // 5 matches BOTH branches -> fails oneOf
    const both = validateJsonSchema(5, oneOfSchema);
    expect(both.valid).toBe(false);
    expect(both.errors[0]).toContain("matched 2 schemas in oneOf");
    // 20 matches only the first branch -> passes oneOf
    expect(validateJsonSchema(20, oneOfSchema).valid).toBe(true);
    // "x" matches 0 branches -> fails oneOf
    expect(validateJsonSchema("x", oneOfSchema).valid).toBe(false);
  });

  it("handles shared DAG sub-schemas cleanly and caps cyclic schemas without stack overflow", () => {
    const addr = {
      type: "object",
      required: ["city"],
      properties: { city: { type: "string" } },
    };
    const orderSchema = {
      type: "object",
      properties: { billing: addr, shipping: addr },
    };
    expect(
      validateJsonSchema({ billing: { city: "NYC" }, shipping: { city: "SF" } }, orderSchema).valid,
    ).toBe(true);

    // Cyclic schema + cyclic data depth termination
    const cyclicSchema: Record<string, unknown> = { type: "object" };
    cyclicSchema.properties = { next: cyclicSchema };

    let deepData: Record<string, unknown> = {};
    let cursor = deepData;
    for (let i = 0; i < 40; i++) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }

    const res = validateJsonSchema(deepData, cyclicSchema);
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain("maximum schema validation depth");
  });
});

describe("extractJsonFromText", () => {
  it("extracts bare JSON, ```json fenced blocks, bare ``` blocks, and prose-embedded JSON", () => {
    expect(extractJsonFromText('{"ok":true,"n":3}')).toEqual({
      ok: true,
      value: { ok: true, n: 3 },
      raw: '{"ok":true,"n":3}',
    });

    expect(extractJsonFromText('[1, 2, 3]')).toEqual({
      ok: true,
      value: [1, 2, 3],
      raw: "[1, 2, 3]",
    });

    const fenced = 'Here is the output:\n```json\n{"status": "ready"}\n```\nDone!';
    expect(extractJsonFromText(fenced)).toEqual({
      ok: true,
      value: { status: "ready" },
      raw: '{"status": "ready"}',
    });

    const plainFence = 'Result:\n```\n{"count": 7}\n```';
    expect(extractJsonFromText(plainFence)).toEqual({
      ok: true,
      value: { count: 7 },
      raw: '{"count": 7}',
    });

    // Embedded JSON containing escaped quotes and braces inside string literals
    const embedded = 'Sure, here you go: {"msg": "brace } and \\"quote\\"", "ok": true} hope that helps.';
    expect(extractJsonFromText(embedded)).toEqual({
      ok: true,
      value: { msg: 'brace } and "quote"', ok: true },
      raw: '{"msg": "brace } and \\"quote\\"", "ok": true}',
    });
  });

  it("returns ok:false on empty or non-JSON prose", () => {
    expect(extractJsonFromText("   ").ok).toBe(false);
    expect(extractJsonFromText("No JSON here at all!").ok).toBe(false);
    expect(extractJsonFromText("```json\n{broken\n```").ok).toBe(false);
  });
});
