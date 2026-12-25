// packages/skill/src/builtins.ts
import type { Skill } from "./types.js";
import type { SkillRegistry } from "./registry.js";
import type { StreamingBus } from "@helm/core";
import type { MemoryStore } from "@helm/memory";

/** API token usage snapshot for `/stats`. */
export interface TokenUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
}

/** Dependencies injected into built-in skills. */
export interface BuiltinDeps {
  /** Get all registered tool names. */
  getToolNames: () => string[];
  /** Get message history length. */
  getMessageCount: () => number;
  /** Get turn count. */
  getTurnCount: () => number;
  /** Provider name. */
  providerName: string;
  /** Journal path. */
  journalPath: string;
  /** Get loaded plugin info. */
  getPlugins: () => Array<{ name: string; version: string; toolCount: number }>;
  /** Get loaded hook config summary. */
  getHooks?: () => { rules: Array<{ event: string; matcher: string; command: string }>; bypassTrust: boolean; disabled: boolean };
  /** Trust a hook command (for `/hooks trust <cmd>`). */
  trustHook?: (command: string) => void;
  /** Revoke trust for a hook command (for `/hooks untrust <cmd>`). */
  untrustHook?: (command: string) => boolean;
  /** Extra REPL built-in commands to display in `/help`. */
  extraCommands?: Array<{ name: string; description: string }>;
  /** Get usage status (session and daily). */
  getUsageStatus?: () => { session: string; daily: string };
  /** Get detailed cost breakdown & cache savings (for `/cost`). */
  getCostBreakdown?: () => string;
  /** Get recent user prompt history entries (for `/history [n]`). */
  getPromptHistory?: (limit?: number) => string[];
  /** Get real API token totals for the current session (for `/stats`). */
  getTokenUsage?: () => TokenUsageSnapshot | undefined;
  /** Get memory store (if available). */
  getMemoryStore?: () => MemoryStore | undefined;
  /** Clear message history (resets to system message). Returns new count. */
  clearMessages: () => number;
  /** Signal the REPL to close. */
  close: () => void;
  /** Skill registry (for /help to list skills). */
  registry: SkillRegistry;
  /** Get the StreamingBus (if available). */
  getStreamingBus?: () => StreamingBus | undefined;
}

/** Create built-in skills. */
export function createBuiltinSkills(deps: BuiltinDeps): Skill[] {
  return [
    createHelpSkill(deps),
    createToolsSkill(deps),
    createClearSkill(deps),
    createExitSkill(deps),
    createStatsSkill(deps),
    createPluginsSkill(deps),
    createHooksSkill(deps),
    createUsageSkill(deps),
    createCostSkill(deps),
    createHistorySkill(deps),
    createMemorySkill(deps),
  ];
}

function createHelpSkill(deps: BuiltinDeps): Skill {
  return {
    name: "help",
    description: "List all available skills",
    handler: async (_input, _ctx) => {
      const skills = deps.registry.list();
      const extra = deps.extraCommands ?? [];
      if (skills.length === 0 && extra.length === 0) {
        return "No skills registered.";
      }
      const seen = new Set<string>(skills.map((s) => s.name.toLowerCase()));
      const lines = skills.map((s) => `  /${s.name}  — ${s.description}`);
      for (const cmd of extra) {
        const name = cmd.name.trim().replace(/^\/+/, "").toLowerCase();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        lines.push(`  /${name}  — ${cmd.description}`);
      }
      const total = lines.length;
      if (total === 0) {
        return "No skills registered.";
      }
      return `Skills (${total}):\n${lines.join("\n")}\n\nCtrl-C interrupt  |  Ctrl-D exit  |  Ctrl-X Ctrl-E external editor`;
    },
  };
}

function createToolsSkill(deps: BuiltinDeps): Skill {
  return {
    name: "tools",
    description: "List all available tools",
    handler: async (_input, _ctx) => {
      const names = deps.getToolNames();
      if (names.length === 0) return "No tools registered.";
      return `Tools (${names.length}):\n${names.map((n) => `  • ${n}`).join("\n")}`;
    },
  };
}

function createClearSkill(deps: BuiltinDeps): Skill {
  return {
    name: "clear",
    description: "Clear conversation history",
    handler: async (_input, _ctx) => {
      const count = Math.max(0, deps.clearMessages());
      return `Conversation history cleared. (${count} messages removed)`;
    },
  };
}

function createExitSkill(deps: BuiltinDeps): Skill {
  return {
    name: "exit",
    description: "Exit REPL",
    handler: async (_input, _ctx) => {
      deps.close();
      return "Goodbye.";
    },
  };
}

function createStatsSkill(deps: BuiltinDeps): Skill {
  return {
    name: "stats",
    description: "Show session statistics",
    handler: async (_input, _ctx) => {
      const lines = [
        "Session stats:",
        `  Messages: ${deps.getMessageCount()}`,
        `  Turns:    ${deps.getTurnCount()}`,
        `  Provider: ${deps.providerName}`,
        `  Journal:  ${deps.journalPath}`,
      ];

      const tokenUsage = deps.getTokenUsage?.();
      if (tokenUsage) {
        lines.push("");
        lines.push("API tokens:");
        const cacheNote =
          tokenUsage.inputTokens > 0 && tokenUsage.cachedTokens > 0
            ? ` (cached: ${tokenUsage.cachedTokens}, ${(Math.min(1, tokenUsage.cachedTokens / tokenUsage.inputTokens) * 100).toFixed(1)}%)`
            : tokenUsage.cachedTokens > 0
              ? ` (cached: ${tokenUsage.cachedTokens})`
              : "";
        lines.push(`  Input tokens:     ${tokenUsage.inputTokens}${cacheNote}`);
        lines.push(`  Output tokens:    ${tokenUsage.outputTokens}`);
        if (tokenUsage.reasoningTokens > 0) {
          lines.push(`  Reasoning tokens: ${tokenUsage.reasoningTokens}`);
        }
      }

      const bus = deps.getStreamingBus?.();
      if (bus) {
        const s = bus.stats;
        const textChars = s.textChars ?? s.textTokens;
        const thinkingChars = s.thinkingChars ?? s.thinkingTokens;
        lines.push("");
        lines.push("Streaming stats:");
        lines.push(`  Text chars:       ${textChars}`);
        lines.push(`  Tool call deltas: ${s.toolCallDeltaCount}`);
        lines.push(`  Thinking chars:   ${thinkingChars}`);
      }

      return lines.join("\n");
    },
  };
}

function createPluginsSkill(deps: BuiltinDeps): Skill {
  return {
    name: "plugins",
    description: "List loaded plugins",
    handler: async (_input, _ctx) => {
      const plugins = deps.getPlugins();
      if (plugins.length === 0) return "No plugins loaded.";
      return `Plugins (${plugins.length}):\n${plugins.map((p) => `  • ${p.name} v${p.version} (${p.toolCount} tools)`).join("\n")}`;
    },
  };
}

function createHooksSkill(deps: BuiltinDeps): Skill {
  return {
    name: "hooks",
    description: "List or manage hooks (trust/untrust)",
    handler: async (input, _ctx) => {
      const trimmed = input.trim();
      const wsMatch = /\s/.exec(trimmed);
      const sub = (wsMatch ? trimmed.slice(0, wsMatch.index) : trimmed).toLowerCase();
      const arg = wsMatch ? trimmed.slice(wsMatch.index + 1).trim() : "";

      if (sub === "trust") {
        if (!arg) return "Usage: /hooks trust <command>";
        if (!deps.trustHook) return "Hook trust management not available.";
        deps.trustHook(arg);
        return `Trusted hook command: ${arg}`;
      }

      if (sub === "untrust") {
        if (!arg) return "Usage: /hooks untrust <command>";
        if (!deps.untrustHook) return "Hook trust management not available.";
        const removed = deps.untrustHook(arg);
        return removed
          ? `Revoked trust for hook command: ${arg}`
          : `Hook command was not in trust registry: ${arg}`;
      }

      const hooks = deps.getHooks?.();
      if (!hooks) return "Hooks: not available.";
      if (hooks.disabled) return "Hooks: disabled (--no-hooks).";

      const lines = [`Hooks (trust bypass: ${hooks.bypassTrust ? "yes" : "no"}):`];
      if (hooks.rules.length === 0) {
        lines.push("  No hooks configured.");
      } else {
        for (const rule of hooks.rules) {
          lines.push(`  ${rule.event}  matcher=${rule.matcher || "*"}  → ${rule.command}`);
        }
      }
      return lines.join("\n");
    },
  };
}

function createUsageSkill(deps: BuiltinDeps): Skill {
  return {
    name: "usage",
    description: "Show token usage and cost statistics",
    handler: async (_input, _ctx) => {
      const usage = deps.getUsageStatus?.();
      if (!usage) return "Usage tracking not available.";
      return `${usage.session}\n\n${usage.daily}`;
    },
  };
}

/** Create the `/cost` built-in skill displaying detailed cost breakdown & cache savings. */
export function createCostSkill(deps: BuiltinDeps): Skill {
  return {
    name: "cost",
    description: "Show detailed cost breakdown and cache savings",
    handler: async (_input, _ctx) => {
      const breakdown = deps.getCostBreakdown?.();
      if (!breakdown) return "Cost breakdown not available.";
      return breakdown;
    },
  };
}

const DEFAULT_HISTORY_LIMIT = 20;

/** Create the `/history [n]` built-in skill showing recent numbered prompts (default last 20). */
export function createHistorySkill(deps: BuiltinDeps): Skill {
  return {
    name: "history",
    description: "Show recent prompt history (/history [n])",
    handler: async (input, _ctx) => {
      if (!deps.getPromptHistory) return "Prompt history not available.";

      const trimmed = input.trim();
      let limit = DEFAULT_HISTORY_LIMIT;
      if (trimmed.length > 0) {
        if (!/^\d+$/.test(trimmed)) {
          return "Usage: /history [n] (n must be a positive integer)";
        }
        const parsed = Number.parseInt(trimmed, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          return "Usage: /history [n] (n must be a positive integer)";
        }
        limit = parsed;
      }

      const entries = deps.getPromptHistory(limit);
      if (!entries || entries.length === 0) {
        return "No prompt history yet.";
      }

      const shown = entries.length > limit ? entries.slice(-limit) : entries;
      const padWidth = String(shown.length).length;
      const lines = shown.map((entry, idx) => {
        const singleLine = entry.replace(/\r?\n/g, " ↵ ").trim();
        return `  ${String(idx + 1).padStart(padWidth)}. ${singleLine}`;
      });
      return `Prompt history (${shown.length}):\n${lines.join("\n")}`;
    },
  };
}

function createMemorySkill(deps: BuiltinDeps): Skill {
  return {
    name: "memory",
    description: "Manage persistent memory (list/show/search/clear/export/import)",
    handler: async (input, _ctx) => {
      const store = deps.getMemoryStore?.();
      if (!store) return "Memory not available.";

      const trimmed = input.trim();
      const wsMatch = /\s/.exec(trimmed);
      const sub = (wsMatch ? trimmed.slice(0, wsMatch.index) : trimmed).toLowerCase() || "list";
      const arg = wsMatch ? trimmed.slice(wsMatch.index + 1).trimStart() : "";

      switch (sub) {
        case "list": {
          const s = store.summary();
          const lines = [
            "Memory summary:",
            `  Instructions: ${s.instructions} section(s)`,
            `  Auto memory:  ${s.auto} section(s)`,
            `  Rules:        ${s.rules} rule(s)`,
            `  Total lines:  ${s.totalLines}`,
          ];
          if (s.errors > 0) lines.push(`  Errors:       ${s.errors}`);
          return lines.join("\n");
        }

        case "show": {
          const result = store.load();
          const out: string[] = [];

          if (result.instructions.length > 0) {
            out.push("── Instructions ──");
            for (const entry of result.instructions) {
              const label = entry.heading ?? entry.source;
              out.push(`  [${entry.scope}] ${label}`);
              const preview = entry.content.split("\n").slice(0, 3).join(" | ");
              out.push(`    ${preview.length > 80 ? preview.slice(0, 79) + "…" : preview}`);
            }
          }

          if (result.auto.length > 0) {
            if (out.length > 0) out.push("");
            out.push("── Auto Memory ──");
            for (const entry of result.auto) {
              const label = entry.heading ?? entry.source;
              out.push(`  ${label}`);
              const preview = entry.content.split("\n").slice(0, 2).join(" | ");
              out.push(`    ${preview.length > 80 ? preview.slice(0, 79) + "…" : preview}`);
            }
          }

          if (result.rules.length > 0) {
            if (out.length > 0) out.push("");
            out.push("── Rules ──");
            for (const rule of result.rules) {
              out.push(`  ${rule.description}  globs=[${rule.globs.join(", ")}]`);
            }
          }

          if (out.length === 0) return "No memory loaded.";
          return out.join("\n");
        }

        case "search": {
          if (!arg.trim()) return "Usage: /memory search <keyword>";
          const keyword = arg.trim();
          const matches = store.search(keyword);
          if (matches.length === 0) return `No matches for "${keyword}".`;
          const lines = [`Found ${matches.length} match(es) for "${keyword}":`];
          for (const m of matches.slice(0, 10)) {
            const source = "source" in m.entry ? m.entry.source : (m.entry as { source: string }).source;
            lines.push(`  ${source}: ${m.match}`);
          }
          if (matches.length > 10) lines.push(`  ... and ${matches.length - 10} more`);
          return lines.join("\n");
        }

        case "clear": {
          const scope = (arg.trim() || "session") as "session" | "project" | "all";
          if (!["session", "project", "all"].includes(scope)) {
            return "Usage: /memory clear [session|project|all]";
          }
          store.clear(scope);
          return `Memory cleared (scope: ${scope}).`;
        }

        case "export": {
          return store.exportAll();
        }

        case "import": {
          if (!arg.trim()) return "Usage: /memory import <content>";
          store.importAll(arg);
          return "Memory imported.";
        }

        default:
          return "Usage: /memory [list|show|search|clear|export|import] [args]";
      }
    },
  };
}
