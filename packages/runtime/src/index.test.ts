import { describe, it, expect } from "vitest";
import {
  ScriptedProvider,
  AgentLoop,
  ToolRuntime,
  PermissionRuntime,
  BackgroundTaskManager,
  createBashOutputTool,
  createBashKillTool,
  registerBackgroundTools,
  createApplyPatchTool,
  expandBraces,
  matchGlob,
  GitignoreMatcher,
  loadRootGitignore,
  parseUnifiedDiff,
  FILE_TOOL_RISK_LEVELS,
  BACKGROUND_TOOL_RISK_LEVELS,
  type AgentLoopOptions,
  type MessageRecord,
  type ToolRuntimeOptions,
} from "./index.js";
import { RiskLevel } from "@helm/core";

describe("@helm/runtime", () => {
  it("should export ScriptedProvider", () => {
    expect(typeof ScriptedProvider).toBe("function");
  });

  it("should export AgentLoop", () => {
    expect(typeof AgentLoop).toBe("function");
  });

  it("should export ToolRuntime", () => {
    expect(typeof ToolRuntime).toBe("function");
  });

  it("should export PermissionRuntime", () => {
    expect(typeof PermissionRuntime).toBe("function");
  });

  it("should export permission types from core", () => {
    expect(RiskLevel).toBeDefined();
    expect(RiskLevel.LOW).toBe("LOW");
  });

  it("should re-export AgentLoopOptions, MessageRecord, and ToolRuntimeOptions", () => {
    const opts: AgentLoopOptions = { maxTurns: 5, planMode: true };
    const msg: MessageRecord = { role: "assistant", content: "ok", thinkingSignature: "sig" };
    const trOpts: ToolRuntimeOptions = { defaultTimeoutMs: 1000 };
    expect(opts.planMode).toBe(true);
    expect(msg.thinkingSignature).toBe("sig");
    expect(trOpts.defaultTimeoutMs).toBe(1000);
  });

  it("should export Sprint 2 background task, patch, glob, and gitignore helpers", () => {
    expect(typeof BackgroundTaskManager).toBe("function");
    expect(typeof createBashOutputTool).toBe("function");
    expect(typeof createBashKillTool).toBe("function");
    expect(typeof registerBackgroundTools).toBe("function");
    expect(typeof createApplyPatchTool).toBe("function");
    expect(typeof expandBraces).toBe("function");
    expect(typeof matchGlob).toBe("function");
    expect(typeof GitignoreMatcher).toBe("function");
    expect(typeof loadRootGitignore).toBe("function");
    expect(typeof parseUnifiedDiff).toBe("function");
    expect(FILE_TOOL_RISK_LEVELS.apply_patch).toBe(RiskLevel.HIGH);
    expect(BACKGROUND_TOOL_RISK_LEVELS.bash_output).toBe(RiskLevel.LOW);
    expect(BACKGROUND_TOOL_RISK_LEVELS.bash_kill).toBe(RiskLevel.HIGH);
  });
});
