// packages/skill/src/registry.ts
import type { JsonlJournal } from "@helm/core";
import type { Skill, SkillContext } from "./types.js";

/** Options for SkillRegistry. */
export interface SkillRegistryOptions {
  /** Journal for emitting skill events. */
  journal?: JsonlJournal;
  /** Run ID for journal events. */
  runId?: string;
}

/**
 * Central registry for all skills.
 *
 * Skills are registered from multiple sources (built-in, plugins, user files).
 * Lookup is by name (case-insensitive, without leading slash).
 * First registration wins on name conflicts.
 */
function normalizeSkillName(name: string): string {
  const trimmed = name.trim();
  const withoutSlash = trimmed.replace(/^\/+/, "");
  return withoutSlash.trim().toLowerCase();
}

export class SkillRegistry {
  private skills = new Map<string, Skill>();
  private journal?: JsonlJournal;
  private runId: string;

  constructor(options: SkillRegistryOptions = {}) {
    this.journal = options.journal;
    this.runId = options.runId ?? "skill";
  }

  /**
   * Register a skill. First registration wins on name conflict.
   * Returns `true` if registered, or `false` if skipped due to an existing collision.
   */
  register(skill: Skill): boolean {
    const key = normalizeSkillName(skill.name);
    if (!key || /\s/.test(key)) {
      throw new Error("Skill name must be non-empty without whitespace");
    }
    if (typeof skill.handler !== "function") {
      throw new Error(`Skill "${key}" must provide a handler function`);
    }
    if (this.skills.has(key)) return false; // first wins
    this.skills.set(key, { ...skill, name: key });
    return true;
  }

  /** Remove a skill by name. Returns `true` if it existed and was removed. */
  unregister(name: string): boolean {
    const key = normalizeSkillName(name);
    if (!key) return false;
    return this.skills.delete(key);
  }

  /** Look up a skill by name (case-insensitive, without leading slash). */
  get(name: string): Skill | undefined {
    const key = normalizeSkillName(name);
    if (!key) return undefined;
    return this.skills.get(key);
  }

  /** Check if a skill exists. */
  has(name: string): boolean {
    const key = normalizeSkillName(name);
    if (!key) return false;
    return this.skills.has(key);
  }

  /** List all registered skills. */
  list(): Skill[] {
    return Array.from(this.skills.values());
  }

  /** Execute a skill by name. Returns the handler's text output. */
  async execute(name: string, input: string, ctx: SkillContext): Promise<string> {
    const key = normalizeSkillName(name);
    const skill = key ? this.skills.get(key) : undefined;
    if (!skill) {
      const display = key || name.trim().replace(/^\/+/, "");
      return `Unknown skill: /${display}. Type /help for available skills.`;
    }

    // Emit skill:call event
    await this.emitCall(key, input);

    try {
      const result = await skill.handler(input, ctx);
      if (result === undefined || result === null) return "";
      return typeof result === "string" ? result : String(result);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await this.emitError(key, errorMsg);
      return `Error in /${key}: ${errorMsg}`;
    }
  }

  /** Number of registered skills. */
  get count(): number {
    return this.skills.size;
  }

  private async emitCall(name: string, input: string): Promise<void> {
    if (!this.journal) return;
    try {
      await this.journal.append({
        type: "skill:call",
        runId: this.runId,
        skillName: name,
        input,
        timestamp: Date.now(),
      });
    } catch { /* best-effort */ }
  }

  private async emitError(name: string, message: string): Promise<void> {
    if (!this.journal) return;
    try {
      await this.journal.append({
        type: "skill:error",
        runId: this.runId,
        skillName: name,
        message,
        timestamp: Date.now(),
      });
    } catch { /* best-effort */ }
  }
}
