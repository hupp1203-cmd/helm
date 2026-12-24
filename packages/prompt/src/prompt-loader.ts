// packages/prompt/src/prompt-loader.ts

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, relative, isAbsolute } from "node:path";

/**
 * Prompt loader with layered file resolution.
 *
 * Lookup order:
 *   1. Project-level: .helm/prompts/<name>.tpl
 *   2. Global-level:  ~/.helm/prompts/<name>.tpl
 *   3. Built-in default
 *
 * Per-provider: when loading "default", first try <provider>.tpl, fallback to default.tpl.
 */

export interface PromptLoaderOptions {
  /** Project root directory (for .helm/prompts/). */
  projectRoot?: string;
  /** Home directory (for ~/.helm/prompts/). */
  homeDir?: string;
  /** Current provider name (for per-provider templates). */
  providerName?: string;
}

export interface ParsedOutputStyle {
  name?: string;
  description?: string;
  body: string;
  keepCodingInstructions: boolean;
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export class PromptLoader {
  private projectRoot: string;
  private homeDir: string;
  private providerName: string;

  constructor(options: PromptLoaderOptions = {}) {
    this.projectRoot = options.projectRoot ?? process.cwd();
    this.homeDir = options.homeDir ?? homedir();
    this.providerName = options.providerName ?? "default";
  }

  /** Update the current provider name used for per-provider template resolution. */
  setProviderName(providerName: string): void {
    this.providerName = providerName || "default";
  }

  /**
   * Load a prompt template by name.
   * For "default", tries provider-specific template first then falls back to "default".
   * For explicit names (e.g. "coding"), tries the requested name first.
   */
  loadTemplate(name: string): string | null {
    if (name === "default" && this.providerName !== "default") {
      const providerTemplate = this.resolveTemplate(this.providerName);
      if (providerTemplate !== null) return providerTemplate;
    }

    const namedTemplate = this.resolveTemplate(name);
    if (namedTemplate !== null) return namedTemplate;

    if (name !== "default" && name !== this.providerName && this.providerName !== "default") {
      return this.resolveTemplate(this.providerName);
    }

    return null;
  }

  /**
   * Load a prompt template directly from an explicit file path (e.g. `--prompt-file`).
   * Returns null if the file does not exist or cannot be read.
   */
  loadTemplateFile(filePath: string): string | null {
    const resolved = resolve(filePath);
    if (!existsSync(resolved)) return null;
    try {
      return readFileSync(resolved, "utf-8");
    } catch {
      return null;
    }
  }

  /**
   * Resolve a template name to file content.
   * Searches project-level first, then global-level, with path traversal protection.
   */
  private resolveTemplate(name: string): string | null {
    const fileName = name.endsWith(".tpl") ? name : `${name}.tpl`;

    // Project-level
    const projectBase = resolve(this.projectRoot, ".helm", "prompts");
    const projectPath = resolve(projectBase, fileName);
    if (isInsideDir(projectBase, projectPath) && existsSync(projectPath)) {
      return readFileSync(projectPath, "utf-8");
    }

    // Global-level
    const globalBase = resolve(this.homeDir, ".helm", "prompts");
    const globalPath = resolve(globalBase, fileName);
    if (isInsideDir(globalBase, globalPath) && existsSync(globalPath)) {
      return readFileSync(globalPath, "utf-8");
    }

    return null;
  }

  /**
   * Load an output style by name from .helm/output-styles/ or ~/.helm/output-styles/.
   */
  loadOutputStyle(name: string): ParsedOutputStyle | null {
    const fileName = name.endsWith(".md") ? name : `${name}.md`;

    // Try project-level first
    const projectBase = resolve(this.projectRoot, ".helm", "output-styles");
    const projectPath = resolve(projectBase, fileName);
    if (isInsideDir(projectBase, projectPath) && existsSync(projectPath)) {
      return this.parseOutputStyle(readFileSync(projectPath, "utf-8"));
    }

    // Global-level
    const globalBase = resolve(this.homeDir, ".helm", "output-styles");
    const globalPath = resolve(globalBase, fileName);
    if (isInsideDir(globalBase, globalPath) && existsSync(globalPath)) {
      return this.parseOutputStyle(readFileSync(globalPath, "utf-8"));
    }

    return null;
  }

  /**
   * Parse output style markdown with optional YAML front-matter.
   * Supports CRLF line endings and empty front-matter blocks.
   */
  private parseOutputStyle(content: string): ParsedOutputStyle {
    const normalized = content.replace(/\r\n/g, "\n");
    const frontMatterMatch = normalized.match(/^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)([\s\S]*)$/m);

    if (!frontMatterMatch || frontMatterMatch.index !== 0) {
      return { body: normalized.trim(), keepCodingInstructions: true };
    }

    const frontMatter = frontMatterMatch[1]!;
    const body = frontMatterMatch[2]!.trim();
    let keepCodingInstructions = true;
    let name: string | undefined;
    let description: string | undefined;

    for (const rawLine of frontMatter.split("\n")) {
      const line = rawLine.trim();
      const keepMatch = line.match(/^keep-coding-instructions:\s*(true|false)$/i);
      if (keepMatch) {
        keepCodingInstructions = keepMatch[1]!.toLowerCase() === "true";
        continue;
      }
      const nameMatch = line.match(/^name:\s*(.+)$/);
      if (nameMatch) {
        name = nameMatch[1]!.trim();
        continue;
      }
      const descMatch = line.match(/^description:\s*(.+)$/);
      if (descMatch) {
        description = descMatch[1]!.trim();
      }
    }

    return {
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      body,
      keepCodingInstructions,
    };
  }

  /**
   * Load global and project vars.json files separately so callers can apply
   * proper layer precedence (PROJECT_FILE overrides GLOBAL_FILE).
   */
  loadVarsFilesLayered(): {
    global: Record<string, string> | null;
    project: Record<string, string> | null;
  } {
    const globalPath = resolve(this.homeDir, ".helm", "prompts", "vars.json");
    const projectPath = resolve(this.projectRoot, ".helm", "prompts", "vars.json");
    return {
      global: existsSync(globalPath) ? this.parseVarsFile(globalPath) : null,
      project: existsSync(projectPath) ? this.parseVarsFile(projectPath) : null,
    };
  }

  /**
   * Load variables from vars.json files merged (project overrides global).
   */
  loadVarsFile(): Record<string, string> | null {
    const layered = this.loadVarsFilesLayered();
    if (!layered.global && !layered.project) return null;
    return {
      ...(layered.global ?? {}),
      ...(layered.project ?? {}),
    };
  }

  private parseVarsFile(filePath: string): Record<string, string> | null {
    try {
      const content = readFileSync(filePath, "utf-8");
      const parsed: unknown = JSON.parse(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      const result: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string") {
          result[key] = value;
        }
      }
      return result;
    } catch {
      return null;
    }
  }
}
