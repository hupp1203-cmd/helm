import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { RiskLevel } from "@helm/core";
import type { PermissionRuntime, WorkspaceGuard } from "@helm/runtime";
import { theme } from "./theme.js";
import { isBinary } from "./sanitize.js";
import { computeUnifiedDiff, renderUnifiedDiff } from "./diff.js";
import type { TurnStateMachine } from "./state-machine.js";
import { formatRiskLabel, type StatusController } from "./repl-ui.js";

export interface PendingApproval {
  toolName: string;
  resolve: (answer: string) => void;
}

export interface ApprovalRequestInfo {
  toolName: string;
  args: Record<string, unknown>;
  riskLevel?: RiskLevel;
  reason: string;
}

/**
 * Compute a unified diff preview BEFORE executing a mutating file tool
 * (`write`, `edit`, `multi_edit`, `apply_patch`), validated through `WorkspaceGuard`.
 * Returns `null` for non-file tools, binary files, invalid paths, or no-op changes.
 */
export function buildPreApprovalDiff(
  toolName: string,
  args: Record<string, unknown>,
  workspaceGuard: WorkspaceGuard,
  workspaceRoot: string,
): string | null {
  if (toolName === "apply_patch") {
    const patchText = typeof args.patch === "string" ? args.patch.trim() : "";
    return patchText || null;
  }

  if (toolName !== "write" && toolName !== "edit" && toolName !== "multi_edit") {
    return null;
  }

  const rawPath = typeof args.filePath === "string" ? args.filePath : "";
  if (!rawPath) return null;

  let resolved: string;
  try {
    resolved = workspaceGuard.validate(rawPath);
  } catch {
    return null;
  }

  const displayLabel = relative(workspaceRoot, resolved) || rawPath;
  let oldText = "";
  if (existsSync(resolved)) {
    try {
      const buf = readFileSync(resolved);
      if (isBinary(buf)) return null;
      oldText = buf.toString("utf-8");
    } catch {
      return null;
    }
  } else if (toolName !== "write") {
    return null;
  }

  let newText: string;
  if (toolName === "write") {
    newText = typeof args.content === "string" ? args.content : "";
  } else if (toolName === "edit") {
    const oldStr = typeof args.oldString === "string" ? args.oldString : "";
    const newStr = typeof args.newString === "string" ? args.newString : "";
    if (!oldStr || !oldText.includes(oldStr)) return null;
    newText =
      args.replaceAll === true
        ? oldText.split(oldStr).join(newStr)
        : oldText.replace(oldStr, () => newStr);
  } else {
    // multi_edit
    if (!Array.isArray(args.edits) || args.edits.length === 0) return null;
    let working = oldText;
    let anyApplied = false;
    for (const rawEdit of args.edits) {
      if (!rawEdit || typeof rawEdit !== "object" || Array.isArray(rawEdit)) continue;
      const e = rawEdit as Record<string, unknown>;
      const oldStr = typeof e.oldString === "string" ? e.oldString : "";
      const newStr = typeof e.newString === "string" ? e.newString : "";
      if (!oldStr || !working.includes(oldStr)) continue;
      working =
        e.replaceAll === true
          ? working.split(oldStr).join(newStr)
          : working.replace(oldStr, () => newStr);
      anyApplied = true;
    }
    if (!anyApplied) return null;
    newText = working;
  }

  const diff = computeUnifiedDiff(oldText, newText, displayLabel);
  return diff || null;
}

export function createApprovalHandler(opts: {
  isTTY: boolean;
  isClosing: () => boolean;
  status: StatusController;
  sm: TurnStateMachine;
  permissionRuntime: PermissionRuntime;
  workspaceGuard: WorkspaceGuard;
  workspaceRoot: string;
  getActiveTurnController: () => AbortController | null;
  setPendingApproval: (pending: PendingApproval | null) => void;
  promptUser?: (promptText: string, toolName: string) => Promise<string>;
}): (info: ApprovalRequestInfo) => Promise<boolean> {
  const {
    isTTY,
    isClosing,
    status,
    sm,
    permissionRuntime,
    workspaceGuard,
    workspaceRoot,
    getActiveTurnController,
    setPendingApproval,
    promptUser,
  } = opts;

  const askLine = (promptText: string, toolName: string): Promise<string> => {
    if (promptUser) {
      return promptUser(promptText, toolName);
    }
    process.stdout.write(theme.bold(promptText));
    return new Promise<string>((resolveAnswer) => {
      const ctrl = getActiveTurnController();
      const onAbort = () => {
        setPendingApproval(null);
        resolveAnswer("n");
      };
      if (ctrl?.signal.aborted) {
        onAbort();
        return;
      }
      ctrl?.signal.addEventListener("abort", onAbort, { once: true });
      setPendingApproval({
        toolName,
        resolve: (val: string) => {
          ctrl?.signal.removeEventListener("abort", onAbort);
          setPendingApproval(null);
          resolveAnswer(val);
        },
      });
    });
  };

  return async (info: ApprovalRequestInfo): Promise<boolean> => {
    if (!isTTY || isClosing()) return false;
    status.getSpinner()?.stop();
    if (sm.canSend("waiting_approval")) sm.send("waiting_approval");

    const argsPreviewStr = JSON.stringify(info.args);
    const shortArgs =
      argsPreviewStr.length > 160 ? argsPreviewStr.slice(0, 159) + "…" : argsPreviewStr;
    const preDiff = buildPreApprovalDiff(
      info.toolName,
      info.args,
      workspaceGuard,
      workspaceRoot,
    );

    console.log("");
    console.log(
      theme.warning(
        `⚠ Permission required: ${theme.bold(info.toolName)} [risk: ${formatRiskLabel(info.riskLevel)}]`,
      ),
    );
    console.log(theme.dim(`  Args: ${shortArgs}`));
    console.log(theme.dim(`  Reason: ${info.reason}`));
    if (preDiff) {
      console.log(renderUnifiedDiff(preDiff, theme, 20));
    }

    let shownFullDiff = false;
    let normalized = "";
    while (true) {
      const promptLabel =
        preDiff && !shownFullDiff
          ? "  Approve? [y/N/a(lways)/d(iff)]: "
          : "  Approve? [y/N/a(lways)]: ";
      const answer = await askLine(promptLabel, info.toolName);
      normalized = answer.trim().toLowerCase();
      if (preDiff && (normalized === "d" || normalized === "diff")) {
        console.log("");
        console.log(renderUnifiedDiff(preDiff, theme, 500));
        shownFullDiff = true;
        continue;
      }
      break;
    }

    if (sm.canSend("running")) sm.send("running");
    if (normalized === "a" || normalized === "always") {
      permissionRuntime.allow({
        pattern: info.toolName,
        riskLevel: info.riskLevel ?? RiskLevel.MEDIUM,
        description: "Approved for session via prompt",
      });
      console.log(theme.success(`  ✓ Allowed "${info.toolName}" for this session.`));
      return true;
    }
    if (normalized === "y" || normalized === "yes") {
      console.log(theme.success(`  ✓ Allowed "${info.toolName}" once.`));
      return true;
    }
    console.log(theme.dim(`  ⊘ Denied "${info.toolName}".`));
    return false;
  };
}
