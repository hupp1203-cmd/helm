// packages/cli/src/status-bar.ts
import type { Theme } from "./theme.js";

export interface StatusBarOptions {
  theme: Theme;
  cols: number;
  model: string;
  mode: string;
  contextPct: number;
  cost: number | null;
  durationMs: number;
  currentTool: string | null;
  bgTasks: number;
  /** Optional reasoning/thinking characters streamed in the active turn. */
  thinkingChars?: number;
  /** Optional compact budget label (e.g. "12k/128k" or "$0.12/$5.00"). */
  budgetLabel?: string;
}

/**
 * Abbreviate a model identifier to fit within `maxLen` characters while
 * preserving meaningful qualifiers (like `-flash`, `-v4`, `-mini`) whenever
 * space allows.
 */
export function modelAbbr(model: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (model.length <= maxLen) return model;

  let candidate = model;
  // Drop provider namespace prefix (e.g. "openrouter/deepseek-v4-flash") if present
  const slashIdx = candidate.lastIndexOf("/");
  if (slashIdx !== -1 && slashIdx < candidate.length - 1) {
    candidate = candidate.slice(slashIdx + 1);
    if (candidate.length <= maxLen) return candidate;
  }

  // Drop trailing context-window annotation (e.g. "[1m]", "[200k]") if present
  const withoutCtx = candidate.replace(/\[\d+[km]\]$/i, "");
  if (withoutCtx !== candidate) {
    candidate = withoutCtx;
    if (candidate.length <= maxLen) return candidate;
  }

  // Drop trailing YYYYMMDD snapshot suffix (e.g. "-20250514") if present
  const withoutDate = candidate.replace(/-\d{8}$/, "");
  if (withoutDate !== candidate) {
    candidate = withoutDate;
    if (candidate.length <= maxLen) return candidate;
  }

  if (maxLen === 1) return candidate.slice(0, 1);
  return candidate.slice(0, maxLen - 1) + "…";
}

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}

function fmtCost(cost: number | null): string {
  if (cost === null) return "n/a";
  return `~$${cost.toFixed(3)}`;
}

function fmtCompactChars(n: number): string {
  const safe = Math.max(0, Math.floor(n));
  if (safe < 1000) return `${safe}`;
  if (safe < 1_000_000) return `${(safe / 1000).toFixed(1)}k`;
  return `${(safe / 1_000_000).toFixed(1)}M`;
}

export function renderStatusBar(opts: StatusBarOptions): string {
  const {
    theme,
    cols,
    model,
    mode,
    contextPct,
    cost,
    durationMs,
    currentTool,
    bgTasks,
    thinkingChars,
    budgetLabel,
  } = opts;

  const ctxColor = contextPct >= 95 ? theme.error
    : contextPct >= 80 ? (s: string) => theme.bold(theme.warning(s))
    : contextPct >= 50 ? theme.warning
    : theme.textMuted;

  const ctxStr = ctxColor(`${contextPct}%`);
  const durStr = theme.textMuted(fmtDuration(durationMs));
  const modeStr = mode === "auto-approve"
    ? theme.error(`⚠ ${mode}`)
    : mode === "auto-deny"
      ? theme.warning(`⊘ ${mode}`)
      : mode === "plan"
        ? theme.info(`📋 ${mode}`)
        : theme.textMuted(mode);
  const sep = theme.borderMuted(" │ ");
  const trimmedBudget = budgetLabel?.trim() || "";
  const hasThinking = typeof thinkingChars === "number" && Number.isFinite(thinkingChars) && thinkingChars > 0;

  if (cols >= 100) {
    const mShort = modelAbbr(model, 28);
    const parts: string[] = [theme.textMuted(mShort), modeStr, `ctx ${ctxStr}`];
    if (trimmedBudget) parts.push(theme.textMuted(trimmedBudget));
    if (hasThinking) parts.push(theme.info(`think ${fmtCompactChars(thinkingChars)}`));
    if (currentTool) parts.push(theme.tool(`⚙ ${currentTool}`));
    if (bgTasks > 0) parts.push(theme.textMuted(`${bgTasks}bg`));
    parts.push(theme.textMuted(fmtCost(cost)));
    parts.push(durStr);
    return parts.join(sep);
  }

  if (cols >= 80) {
    const mShort = modelAbbr(model, 18);
    const parts: string[] = [theme.textMuted(mShort), modeStr, ctxStr];
    if (trimmedBudget && trimmedBudget.length <= 16) parts.push(theme.textMuted(trimmedBudget));
    if (hasThinking) parts.push(theme.info(`think ${fmtCompactChars(thinkingChars)}`));
    if (currentTool) parts.push(theme.tool(`⚙ ${currentTool}`));
    if (bgTasks > 0) parts.push(theme.textMuted(`${bgTasks}bg`));
    parts.push(durStr);
    return parts.join(sep);
  }

  if (cols >= 60) {
    const mShort = modelAbbr(model, 12);
    return [theme.textMuted(mShort), ctxStr, durStr].join(sep);
  }

  const mAbbr = modelAbbr(model, 8);
  return [theme.textMuted(mAbbr), ctxStr, durStr].join(sep);
}

