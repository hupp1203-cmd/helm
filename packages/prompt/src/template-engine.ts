// packages/prompt/src/template-engine.ts

/**
 * Simple template engine for prompt templates.
 *
 * Syntax:
 *   {{variable}}          — variable substitution
 *   {{#if var}}...{{/if}} — conditional block
 *   {{! comment }}        — comment (stripped from output)
 *   \{{literal}}          — escaped literal braces
 */

const MAX_NESTING_DEPTH = 32;
const IF_OPEN_RE = /^#if\s+([\s\S]+)$/;
const FORBIDDEN_TEMPLATE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Allowed runtime value types for template variables. */
export type TemplateVariableValue = string | number | boolean | null | undefined;

/** Options controlling template rendering behavior. */
export interface RenderTemplateOptions {
  /** Throw an error when a referenced variable is missing, undefined, or null. Defaults to false. */
  strict?: boolean;
}

/** Internal typed token to prevent escaped literal braces from being re-parsed as tags. */
type Token =
  | { kind: "text"; value: string }
  | { kind: "tag"; raw: string; inner: string };

/** Parsed template node types. */
type TemplateNode =
  | { type: "text"; value: string }
  | { type: "variable"; name: string }
  | { type: "conditional"; name: string; body: TemplateNode[] }
  | { type: "comment"; value: string };

/**
 * Evaluate template truthiness for conditionals and dynamic layer checks.
 * Treats undefined, null, "", false, "false", and numeric 0 as falsy.
 */
export function isTemplateTruthy(value: TemplateVariableValue): boolean {
  return (
    value !== undefined &&
    value !== null &&
    value !== "" &&
    value !== false &&
    value !== "false" &&
    value !== 0
  );
}

/** Tokenize template string into typed tokens. Supports `\{{` and `\\{{` escaping. */
function tokenizeInternal(template: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let textBuf = "";

  const flushText = () => {
    if (textBuf) {
      tokens.push({ kind: "text", value: textBuf });
      textBuf = "";
    }
  };

  while (i < template.length) {
    const openIdx = template.indexOf("{{", i);
    if (openIdx === -1) {
      textBuf += template.slice(i);
      break;
    }

    // Count consecutive backslashes immediately preceding "{{" within [i, openIdx)
    let bsCount = 0;
    let bsPos = openIdx - 1;
    while (bsPos >= i && template[bsPos] === "\\") {
      bsCount++;
      bsPos--;
    }

    if (bsCount > 0) {
      if (openIdx - bsCount > i) {
        textBuf += template.slice(i, openIdx - bsCount);
      }
      const literalBackslashes = Math.floor(bsCount / 2);
      if (literalBackslashes > 0) {
        textBuf += "\\".repeat(literalBackslashes);
      }
      if (bsCount % 2 === 1) {
        // Odd number of backslashes escapes "{{" into literal text
        textBuf += "{{";
        i = openIdx + 2;
        continue;
      }
      // Even number of backslashes leaves "{{" as a real tag opening
    } else if (openIdx > i) {
      textBuf += template.slice(i, openIdx);
    }

    const closeIdx = template.indexOf("}}", openIdx + 2);
    if (closeIdx === -1) {
      // Unclosed brace — flush preceding text and emit remainder as literal text token
      flushText();
      tokens.push({ kind: "text", value: template.slice(openIdx) });
      break;
    }

    const rawInner = template.slice(openIdx + 2, closeIdx);
    const inner = rawInner.trim();

    // Non-comment tags cannot contain an unclosed "{{" before "}}"
    if (!inner.startsWith("!")) {
      const nextOpen = template.indexOf("{{", openIdx + 1);
      if (nextOpen !== -1 && nextOpen < closeIdx) {
        if (nextOpen === openIdx + 1) {
          // Triple+ brace e.g. {{{var}}} -> emit leading "{" as text, then parse {{var}}
          textBuf += "{";
          i = openIdx + 1;
        } else {
          // Earlier unclosed "{{" before a later tag -> emit "{{" as literal text
          textBuf += "{{";
          i = openIdx + 2;
        }
        continue;
      }
    }

    flushText();
    tokens.push({
      kind: "tag",
      raw: template.slice(openIdx, closeIdx + 2),
      inner,
    });
    i = closeIdx + 2;
  }

  flushText();
  return tokens;
}

/** Tokenize template string into raw string tokens. Supports `\{{` escaping. */
function tokenize(template: string): string[] {
  return tokenizeInternal(template).map((t) => (t.kind === "tag" ? t.raw : t.value));
}

/** Check whether a raw string token is a complete `{{...}}` tag. */
function isTagToken(token: string): boolean {
  return token.length >= 4 && token.startsWith("{{") && token.endsWith("}}");
}

/** Pre-match every `{{#if ...}}` token index to its closing `{{/if}}` token index in O(N). */
function buildIfCloseMap(tokens: Token[]): Map<number, number> {
  const openStack: number[] = [];
  const closeMap = new Map<number, number>();
  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx]!;
    if (t.kind !== "tag") continue;
    if (IF_OPEN_RE.test(t.inner)) {
      openStack.push(idx);
    } else if (t.inner === "/if") {
      const openIdx = openStack.pop();
      if (openIdx !== undefined) {
        closeMap.set(openIdx, idx);
      }
    }
  }
  return closeMap;
}

/** Parse typed token slice [start, end) into AST nodes in O(N). */
function parseRange(
  tokens: Token[],
  start: number,
  end: number,
  closeMap: Map<number, number>,
  depth: number,
): TemplateNode[] {
  if (depth > MAX_NESTING_DEPTH) {
    const fallback: TemplateNode[] = [];
    for (let idx = start; idx < end; idx++) {
      const t = tokens[idx]!;
      fallback.push({ type: "text", value: t.kind === "tag" ? t.raw : t.value });
    }
    return fallback;
  }

  const nodes: TemplateNode[] = [];
  let i = start;

  while (i < end) {
    const token = tokens[i]!;

    if (token.kind === "text") {
      nodes.push({ type: "text", value: token.value });
      i++;
      continue;
    }

    const inner = token.inner;

    // Empty tag {{}} or {{   }} -> literal text
    if (inner === "") {
      nodes.push({ type: "text", value: token.raw });
      i++;
      continue;
    }

    if (inner.startsWith("!")) {
      // Comment — skip during render
      nodes.push({ type: "comment", value: inner.slice(1).trim() });
      i++;
      continue;
    }

    const ifMatch = inner.match(IF_OPEN_RE);
    if (ifMatch) {
      const closeIdx = closeMap.get(i);
      if (closeIdx === undefined || closeIdx >= end) {
        // Unclosed {{#if ...}} — emit as literal text instead of swallowing trailing template
        nodes.push({ type: "text", value: token.raw });
        i++;
        continue;
      }
      const varName = ifMatch[1]!.trim();
      nodes.push({
        type: "conditional",
        name: varName,
        body: parseRange(tokens, i + 1, closeIdx, closeMap, depth + 1),
      });
      i = closeIdx + 1;
      continue;
    }

    // Malformed {{#if}} with no condition name -> literal text
    if (inner === "#if") {
      nodes.push({ type: "text", value: token.raw });
      i++;
      continue;
    }

    if (inner === "/if") {
      // Stray {{/if}} — skip
      i++;
      continue;
    }

    // Variable substitution
    nodes.push({ type: "variable", name: inner });
    i++;
  }

  return nodes;
}

/** Parse typed tokens into AST nodes. */
function parseTokens(tokens: Token[], depth = 0): TemplateNode[] {
  const closeMap = buildIfCloseMap(tokens);
  return parseRange(tokens, 0, tokens.length, closeMap, depth);
}

/** Parse raw string tokens into AST nodes (kept for backward compatibility with tests). */
function parse(tokens: string[], depth = 0): TemplateNode[] {
  const typed: Token[] = tokens.map((token) =>
    isTagToken(token)
      ? { kind: "tag", raw: token, inner: token.slice(2, -2).trim() }
      : { kind: "text", value: token },
  );
  return parseTokens(typed, depth);
}

/** Render AST nodes with variable values (single-pass, prototype-safe lookup). */
function render(
  nodes: TemplateNode[],
  vars: Readonly<Record<string, TemplateVariableValue>>,
  options?: RenderTemplateOptions,
): string {
  const safeVars = vars ?? (Object.create(null) as Record<string, TemplateVariableValue>);
  const strict = options?.strict === true;
  const parts: string[] = [];

  for (const node of nodes) {
    switch (node.type) {
      case "text":
        parts.push(node.value);
        break;
      case "comment":
        // Comments are stripped
        break;
      case "variable": {
        if (!FORBIDDEN_TEMPLATE_KEYS.has(node.name) && Object.hasOwn(safeVars, node.name)) {
          const val = safeVars[node.name];
          if (val !== undefined && val !== null) {
            // Single-pass direct push prevents second-pass template expansion/injection
            parts.push(String(val));
            break;
          }
        }
        if (strict) {
          throw new Error(`Missing template variable: ${node.name}`);
        }
        // In non-strict mode, undefined/null/missing variables render as empty string
        break;
      }
      case "conditional": {
        if (!FORBIDDEN_TEMPLATE_KEYS.has(node.name) && Object.hasOwn(safeVars, node.name)) {
          const val = safeVars[node.name];
          if (isTemplateTruthy(val)) {
            parts.push(render(node.body, safeVars, options));
          }
        }
        break;
      }
    }
  }

  return parts.join("");
}

/**
 * Render a template string with the given variables.
 * Substituted values are never re-parsed or recursively expanded.
 *
 * @param template — template string with {{var}}, {{#if}}, {{!}} syntax
 * @param variables — key-value pairs for substitution
 * @param options — optional rendering behavior (e.g. strict missing-variable checking)
 * @returns rendered string
 */
export function renderTemplate(
  template: string,
  variables: Readonly<Record<string, TemplateVariableValue>>,
  options?: RenderTemplateOptions,
): string {
  const tokens = tokenizeInternal(template);
  const nodes = parseTokens(tokens);
  return render(nodes, variables, options);
}

/**
 * Extract all variable names referenced in a template.
 * Useful for cache key computation (know which dynamic vars are used).
 */
export function extractVariables(template: string): string[] {
  const tokens = tokenizeInternal(template);
  const nodes = parseTokens(tokens);
  const vars = new Set<string>();

  function walk(nodeList: TemplateNode[]): void {
    for (const node of nodeList) {
      if (node.type === "variable") {
        vars.add(node.name);
      } else if (node.type === "conditional") {
        vars.add(node.name);
        walk(node.body);
      }
    }
  }

  walk(nodes);
  return [...vars];
}

/**
 * Compute a 32-bit FNV-1a hash of a string for cache key generation.
 * Uses Math.imul to avoid IEEE-754 float53 precision loss.
 */
export function hashContent(content: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    hash ^= content.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

// Re-export for testing
export { tokenize, parse, render };
