import type { Tool } from "@helm/core";
import { RiskLevel } from "@helm/core";

export type TaskStatus = "pending" | "in_progress" | "completed" | "cancelled";
export type TaskPriority = "low" | "medium" | "high";

export interface TaskItem {
  id: string;
  content: string;
  status: TaskStatus;
  priority?: TaskPriority;
}

const VALID_STATUSES = new Set<string>(["pending", "in_progress", "completed", "cancelled"]);
const VALID_PRIORITIES = new Set<string>(["low", "medium", "high"]);

const STATUS_GLYPH: Record<TaskStatus, string> = {
  pending: "[ ]",
  in_progress: "[~]",
  completed: "[x]",
  cancelled: "[-]",
};

export class TaskStore {
  private items: TaskItem[] = [];
  private listeners = new Set<(items: TaskItem[]) => void>();

  list(): TaskItem[] {
    return this.items.map((item) => ({ ...item }));
  }

  get(id: string): TaskItem | undefined {
    const found = this.items.find((item) => item.id === id);
    return found ? { ...found } : undefined;
  }

  replace(items: TaskItem[]): TaskItem[] {
    const seen = new Set<string>();
    const next: TaskItem[] = [];
    for (const item of items) {
      if (seen.has(item.id)) {
        throw new Error(`Duplicate task id "${item.id}"`);
      }
      seen.add(item.id);
      next.push({
        id: item.id,
        content: item.content,
        status: item.status,
        ...(item.priority !== undefined ? { priority: item.priority } : {}),
      });
    }
    this.items = next;
    const snapshot = this.list();
    for (const fn of [...this.listeners]) {
      try {
        fn(snapshot);
      } catch {
        // isolate subscriber errors
      }
    }
    return snapshot;
  }

  summary(): Record<TaskStatus | "total", number> {
    const counts: Record<TaskStatus | "total", number> = {
      pending: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
      total: this.items.length,
    };
    for (const item of this.items) {
      counts[item.status]++;
    }
    return counts;
  }

  format(): string {
    if (this.items.length === 0) return "No tasks tracked.";
    const s = this.summary();
    const lines = [
      `Tasks (${s.completed}/${s.total} completed, ${s.in_progress} in progress, ${s.pending} pending):`,
    ];
    for (const item of this.items) {
      const prio = item.priority ? ` (${item.priority})` : "";
      lines.push(`  ${STATUS_GLYPH[item.status]} ${item.id}: ${item.content}${prio}`);
    }
    return lines.join("\n");
  }

  onChange(fn: (items: TaskItem[]) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}

export function createTodoWriteTool(store: TaskStore): Tool {
  return {
    name: "todo_write",
    description: "Replace the current session task checklist to plan and track multi-step work.",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "Full ordered list of tasks",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
              priority: { type: "string", enum: ["low", "medium", "high"] },
            },
            required: ["id", "content", "status"],
          },
        },
      },
      required: ["todos"],
    },
    async execute(args: Record<string, unknown>): Promise<string> {
      if (!Array.isArray(args.todos)) {
        return "Error: todos must be an array";
      }
      const parsed: TaskItem[] = [];
      for (let i = 0; i < args.todos.length; i++) {
        const raw = args.todos[i];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return `Error: todos[${i}] must be an object`;
        }
        const o = raw as Record<string, unknown>;
        if (typeof o.id !== "string" || !o.id.trim()) {
          return `Error: todos[${i}].id must be a non-empty string`;
        }
        if (typeof o.content !== "string" || !o.content.trim()) {
          return `Error: todos[${i}].content must be a non-empty string`;
        }
        if (typeof o.status !== "string" || !VALID_STATUSES.has(o.status)) {
          return `Error: todos[${i}].status must be pending, in_progress, completed, or cancelled`;
        }
        let priority: TaskPriority | undefined;
        if (o.priority !== undefined) {
          if (typeof o.priority !== "string" || !VALID_PRIORITIES.has(o.priority)) {
            return `Error: todos[${i}].priority must be low, medium, or high`;
          }
          priority = o.priority as TaskPriority;
        }
        parsed.push({
          id: o.id.trim(),
          content: o.content.trim(),
          status: o.status as TaskStatus,
          ...(priority !== undefined ? { priority } : {}),
        });
      }

      try {
        const updated = store.replace(parsed);
        return JSON.stringify({ todos: updated, summary: store.summary() });
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

export function createTodoReadTool(store: TaskStore): Tool {
  return {
    name: "todo_read",
    description: "Read the current session task checklist and summary counts.",
    riskLevel: RiskLevel.LOW,
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(): Promise<string> {
      return JSON.stringify({ todos: store.list(), summary: store.summary() });
    },
  };
}

export function registerTaskTools(
  toolRuntime: { register(tool: Tool): void },
  store?: TaskStore,
): TaskStore {
  const effective = store ?? new TaskStore();
  toolRuntime.register(createTodoWriteTool(effective));
  toolRuntime.register(createTodoReadTool(effective));
  return effective;
}

export const TASK_TOOL_RISK_LEVELS: Record<string, RiskLevel> = {
  todo_write: RiskLevel.LOW,
  todo_read: RiskLevel.LOW,
};
