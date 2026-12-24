// packages/prompt/src/template-engine.ts

/**
 * Simple template engine for prompt templates.
 *
 * Syntax:
 *   {{variable}}         — variable substitution
 *   {{#if var}}...{{/if}} — conditional block
 *   {{! comment }}       — comment (stripped from output)
 *   \{{literal}}         — escaped literal braces
 */

const MAX_NESTING_DEPTH = 32;

/** Parsed template node types. */
type TemplateNode =
  | { type: "text"; value: string }
  | { type: "variable"; name: string }
  | { type: "conditional"; name: string; body: TemplateNode[] }
  | { type: "comment"; value: string };

/** Tokenize template string into raw tokens. Supports `\{{` escaping. */
function tokenize(template: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  let textBuf = "";

  const flushText = () => {
    if (textBuf) {
      tokens.push(textBuf);
      textBuf = "";
    }
  };

  while (i < template.length) {
    // Handle escaped braces: \{{ -> literal {{
    if (template[i] === "\\" && template.startsWith("{{", i + 1)) {
      textBuf += "{{";
      i += 3;
      continue;
    }

    const openIdx = template.indexOf("{{", i);
    if (openIdx === -1) {
      textBuf += template.slice(i);
      break;
    }

    // Check if this "{{" is preceded by an escape backslash
    if (openIdx > i && template[openIdx - 1] === "\\") {
      textBuf += template.slice(i, openIdx - 1) + "{{";
      i = openIdx + 2;
      continue;
    }

    if (openIdx > i) {
      textBuf += template.slice(i, openIdx);
    }

    const closeIdx = template.indexOf("}}", openIdx + 2);
    if (closeIdx === -1) {
      // Unclosed brace — flush preceding text and emit remainder as literal text token
      flushText();
      tokens.push(template.slice(openIdx));
      break;
    }

    flushText();
    tokens.push(template.slice(openIdx, closeIdx + 2));
    i = closeIdx + 2;
  }

  flushText();
  return tokens;
}

/** Check whether a token is a complete `{{...}}` tag. */
function isTagToken(token: string): boolean {
  return token.length >= 4 && token.startsWith("{{") && token.endsWith("}}");
}

/** Parse tokens into AST nodes. */
function parse(tokens: string[], depth = 0): TemplateNode[] {
  if (depth > MAX_NESTING_DEPTH) {
    return tokens.map((value) => ({ type: "text" as const, value }));
  }

  const nodes: TemplateNode[] = [];
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i]!;

    if (!isTagToken(token)) {
      nodes.push({ type: "text", value: token });
      i++;
      continue;
    }

    // Extract inner content between {{ and }}
    const inner = token.slice(2, -2).trim();

    if (inner.startsWith("!")) {
      // Comment — skip
      nodes.push({ type: "comment", value: inner.slice(1).trim() });
      i++;
      continue;
    }

    const ifMatch = inner.match(/^#if\s+(.+)$/);
    if (ifMatch) {
      // Conditional block — find matching {{/if}}
      const varName = ifMatch[1]!.trim();
      const bodyTokens: string[] = [];
      let nest = 1;
      i++;
      while (i < tokens.length && nest > 0) {
        const t = tokens[i]!;
        if (isTagToken(t)) {
          const innerT = t.slice(2, -2).trim();
          if (/^#if\s+.+$/.test(innerT)) {
            nest++;
          } else if (innerT === "/if") {
            nest--;
            if (nest === 0) {
              i++;
              continue;
            }
          }
        }
        bodyTokens.push(t);
        i++;
      }
      nodes.push({
        type: "conditional",
        name: varName,
        body: parse(bodyTokens, depth + 1),
      });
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

/** Render AST nodes with variable values (prototype-safe lookup). */
function render(nodes: TemplateNode[], vars: Record<string, string>): string {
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
        if (Object.hasOwn(vars, node.name)) {
          const val = vars[node.name];
          if (val !== undefined) {
            parts.push(val);
          }
        }
        // If undefined, render empty string (silent omission)
        break;
      }
      case "conditional": {
        if (Object.hasOwn(vars, node.name)) {
          const val = vars[node.name];
          if (val !== undefined && val !== "" && val !== "false") {
            parts.push(render(node.body, vars));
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
 *
 * @param template — template string with {{var}}, {{#if}}, {{!}} syntax
 * @param variables — key-value pairs for substitution
 * @returns rendered string
 */
export function renderTemplate(
  template: string,
  variables: Record<string, string>,
): string {
  const tokens = tokenize(template);
  const nodes = parse(tokens);
  return render(nodes, variables);
}

/**
 * Extract all variable names referenced in a template.
 * Useful for cache key computation (know which dynamic vars are used).
 */
export function extractVariables(template: string): string[] {
  const tokens = tokenize(template);
  const nodes = parse(tokens);
  const vars = new Set<string>();

  function walk(nodes: TemplateNode[]): void {
    for (const node of nodes) {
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
