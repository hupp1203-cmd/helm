import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface ScaffoldWorkspaceResult {
  created: string[];
  skipped: string[];
}

const DEFAULT_SETTINGS = JSON.stringify(
  {
    provider: "deepseek",
    model: "deepseek-v4-flash",
    theme: "dark",
    maxTurns: 20,
    maxTokens: 16384,
    tokenBudget: 128000,
    budgetMode: "context-window",
  },
  null,
  2,
) + "\n";

const DEFAULT_PROJECT_MEMORY = `# Project Memory

## Architecture
- Describe the repository layout, key packages, and entry points.

## Conventions
- Record coding style, naming, error-handling, and commit conventions.

## Commands
- Build: \`pnpm build\`
- Test: \`pnpm test\`
- Typecheck: \`pnpm typecheck\`
`;

export function scaffoldWorkspace(
  workspaceRoot: string,
  force = false,
): ScaffoldWorkspaceResult {
  const root = resolve(workspaceRoot);
  const targets: Array<{ path: string; content: string }> = [
    {
      path: join(root, ".helm", "settings.json"),
      content: DEFAULT_SETTINGS,
    },
    {
      path: join(root, ".helm", "memory", "project.md"),
      content: DEFAULT_PROJECT_MEMORY,
    },
  ];

  const created: string[] = [];
  const skipped: string[] = [];

  for (const target of targets) {
    if (existsSync(target.path) && !force) {
      skipped.push(target.path);
      continue;
    }
    mkdirSync(dirname(target.path), { recursive: true });
    writeFileSync(target.path, target.content, "utf-8");
    created.push(target.path);
  }

  return { created, skipped };
}
