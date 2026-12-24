// packages/hooks/src/config.ts

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { HookConfig, HookEvent, HookRule } from "./types.js";

const ALL_EVENTS: HookEvent[] = [
  "session:start", "session:end", "user:prompt",
  "pre:tool", "post:tool", "turn:start", "turn:end", "error",
];

/**
 * Load hook configuration from layered sources.
 *
 * Lookup order:
 *   1. Project-level: .helm/hooks.json
 *   2. Global-level:  ~/.helm/hooks.json
 *
 * Rules from both layers are merged (project rules run first, followed by
 * global rules) so a project config cannot silently disable user-level
 * safety/audit hooks.
 */
export function loadHookConfig(options: {
  projectRoot?: string;
  homeDir?: string;
} = {}): HookConfig {
  const projectRoot = options.projectRoot ?? process.cwd();
  const homeDir = options.homeDir ?? homedir();

  const globalConfig = loadSingleConfig(resolve(homeDir, ".helm", "hooks.json"));
  const projectConfig = loadSingleConfig(resolve(projectRoot, ".helm", "hooks.json"));

  const merged: HookConfig = { hooks: {} };

  for (const event of ALL_EVENTS) {
    const projectRules = projectConfig.hooks[event] ?? [];
    const globalRules = globalConfig.hooks[event] ?? [];
    const combined = [...projectRules, ...globalRules];
    if (combined.length > 0) {
      merged.hooks[event] = combined;
    }
  }

  return merged;
}

function loadSingleConfig(filePath: string): HookConfig {
  if (!existsSync(filePath)) {
    return { hooks: {} };
  }
  try {
    const content = readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(content) as unknown;
    return validateHookConfig(parsed);
  } catch {
    return { hooks: {} };
  }
}

function validateHookConfig(raw: unknown): HookConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { hooks: {} };
  const obj = raw as Record<string, unknown>;
  if (!obj.hooks || typeof obj.hooks !== "object" || Array.isArray(obj.hooks)) return { hooks: {} };

  const config: HookConfig = { hooks: {} };

  for (const [event, rules] of Object.entries(obj.hooks as Record<string, unknown>)) {
    if (!ALL_EVENTS.includes(event as HookEvent)) continue;
    if (!Array.isArray(rules)) continue;

    const validatedRules: HookRule[] = [];
    for (const rule of rules) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
      const r = rule as Record<string, unknown>;
      if (!Array.isArray(r.handlers)) continue;

      const handlers = r.handlers
        .filter((h): h is Record<string, unknown> => !!h && typeof h === "object" && !Array.isArray(h))
        .filter((h) => h.type === "command" && typeof h.command === "string" && h.command.trim().length > 0)
        .map((h) => {
          const validTimeout =
            typeof h.timeout === "number" && Number.isFinite(h.timeout) && h.timeout > 0
              ? h.timeout
              : undefined;
          return {
            type: "command" as const,
            command: (h.command as string).trim(),
            timeout: validTimeout,
            statusMessage: typeof h.statusMessage === "string" ? h.statusMessage : undefined,
          };
        });

      if (handlers.length === 0) continue;

      validatedRules.push({
        matcher: typeof r.matcher === "string" ? r.matcher : undefined,
        handlers,
      });
    }

    if (validatedRules.length > 0) {
      config.hooks[event as HookEvent] = validatedRules;
    }
  }

  return config;
}
