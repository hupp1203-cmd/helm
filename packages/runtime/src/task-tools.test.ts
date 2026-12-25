import { describe, it, expect, vi } from "vitest";
import { ToolRuntime } from "./tool-runtime.js";
import { TaskStore, registerTaskTools } from "./task-tools.js";

describe("task-tools", () => {
  it("tracks tasks via todo_write and todo_read with change listeners", async () => {
    const tr = new ToolRuntime();
    const store = registerTaskTools(tr);
    const onChange = vi.fn();
    const unsub = store.onChange(onChange);

    const writeOut = JSON.parse(
      await tr.execute("todo_write", {
        todos: [
          { id: "1", content: "Write code", status: "completed", priority: "high" },
          { id: "2", content: "Add tests", status: "in_progress" },
          { id: "3", content: "Update docs", status: "pending" },
        ],
      }),
    );

    expect(writeOut.summary).toEqual({
      pending: 1,
      in_progress: 1,
      completed: 1,
      cancelled: 0,
      total: 3,
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    const readOut = JSON.parse(await tr.execute("todo_read", {}));
    expect(readOut.todos).toHaveLength(3);
    expect(store.format()).toContain("[x] 1: Write code (high)");
    expect(store.format()).toContain("[~] 2: Add tests");

    unsub();
    expect(store.get("2")?.status).toBe("in_progress");
  });

  it("rejects invalid statuses and duplicate ids", async () => {
    const tr = new ToolRuntime();
    registerTaskTools(tr, new TaskStore());

    expect(
      await tr.execute("todo_write", {
        todos: [{ id: "1", content: "Bad", status: "unknown" }],
      }),
    ).toContain("status must be");

    expect(
      await tr.execute("todo_write", {
        todos: [
          { id: "dup", content: "First", status: "pending" },
          { id: "dup", content: "Second", status: "pending" },
        ],
      }),
    ).toContain("Duplicate task id");
  });
});
