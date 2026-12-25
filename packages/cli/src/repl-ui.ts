import type { RiskLevel } from "@helm/core";
import { theme } from "./theme.js";
import { displayWidth } from "./input-frame.js";
import { renderStatusBar } from "./status-bar.js";
import type { StatusState } from "./repl-types.js";

// Match CSI, OSC, DCS/APC/PM/SOS, 8-bit C1 CSI/OSC, and 2-byte ESC sequences at string start.
const ANSI_PREFIX_RE =
  /^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x1b[P_^X][\s\S]*?(?:\x1b\\|\x9c|$)|\x9b[0-?]*[ -/]*[@-~]|\x9d[\s\S]*?(?:\x07|\x9c|$)|\x1b[()#*+\-./][ -~]|\x1b[@-Z\\-_78])/;

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

export const SPIN_FRAMES = ["✶", "✷", "✸", "✹", "✺", "✹", "✸", "✷"];
export const SPIN_VERBS = [
  "Razzmatazzing", "Conjuring", "Percolating", "Marinating",
  "Noodling", "Tinkering", "Finagling", "Cogitating",
];

// ── Visual width helpers (CJK, emoji & full ANSI/OSC aware) ────────────────

export function visLen(s: string): number {
  return displayWidth(s);
}

export function padVis(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - displayWidth(s)));
}

export function truncVis(s: string, width: number): string {
  if (width <= 0) return "";
  if (displayWidth(s) <= width) return s;
  if (width === 1) return "…";

  const target = width - 1;
  let out = "";
  let vis = 0;
  let i = 0;
  let sawAnsi = false;

  while (i < s.length && vis < target) {
    if (s[i] === "\x1b" || s[i] === "\x9b" || s[i] === "\x9d") {
      const esc = ANSI_PREFIX_RE.exec(s.slice(i));
      if (esc) {
        out += esc[0];
        i += esc[0].length;
        sawAnsi = true;
        continue;
      }
    }

    // Grab the next contiguous plain-text run up to the next escape sequence
    let nextEsc = i;
    while (
      nextEsc < s.length &&
      s[nextEsc] !== "\x1b" &&
      s[nextEsc] !== "\x9b" &&
      s[nextEsc] !== "\x9d"
    ) {
      nextEsc++;
    }
    const plain = s.slice(i, nextEsc);
    i = nextEsc;

    if (graphemeSegmenter) {
      for (const { segment } of graphemeSegmenter.segment(plain)) {
        const w = displayWidth(segment);
        if (vis + w > target) {
          return out + (sawAnsi ? theme.reset : "") + "…";
        }
        out += segment;
        vis += w;
      }
    } else {
      for (const ch of plain) {
        const w = displayWidth(ch);
        if (vis + w > target) {
          return out + (sawAnsi ? theme.reset : "") + "…";
        }
        out += ch;
        vis += w;
      }
    }
  }

  return out + (sawAnsi ? theme.reset : "") + "…";
}

export function termCols(): number {
  return process.stdout.columns || 80;
}

export function hr(): void {
  console.log();
}

export function formatRiskLabel(level?: RiskLevel): string {
  if (level === undefined) return "MEDIUM";
  return String(level);
}

// ── Welcome Box ────────────────────────────────────────────────────────────

const MASCOT = [
  "  ╱▛▀▀▜▄ ▄█▄ ▄▛▀▀▜╲  ",
  " ╱████▙▄▟ ▼ ▙▄▟████╲ ",
  "  ╲▀▜██▛▀███▀▜██▛▀╱  ",
  "    ▝▀ ╱▟▀█▀▙╲ ▀▘    ",
];

const NARROW_BOX = 52;

export function renderWelcomeBox(opts: {
  title: string;
  greeting: string;
  cwd: string;
  tips: string[];
}): string {
  const width = Math.max(8, termCols() - 1);
  const inner = width - 2;
  const titleSeg = `─ ${theme.bold(opts.title)}${theme.border(" ")}`;
  const dashes = Math.max(0, inner - visLen(titleSeg));
  const lines: string[] = [];
  lines.push(theme.border("╭") + titleSeg + theme.border("─".repeat(dashes) + "╮"));

  const bRow = (content: string) => theme.border("│") + content + theme.border("│");

  if (width >= NARROW_BOX) {
    const leftW = 22;
    const rightW = Math.max(1, width - leftW - 6);
    const left: string[] = [
      "",
      ...MASCOT.map((m) => theme.accent(padVis(m, leftW))),
      "",
      `    ${theme.bold(opts.greeting)}`,
    ];
    const right: string[] = [`${theme.bold(theme.accent("Session"))}`, ...opts.tips];
    const rows = Math.max(left.length, right.length);
    for (let r = 0; r < rows; r++) {
      const l = padVis(truncVis(left[r] ?? "", leftW), leftW);
      const sep = theme.dim("│");
      const rt = padVis(truncVis(right[r] ?? "", rightW), rightW);
      lines.push(bRow(" " + l + " " + sep + " " + rt));
    }
  } else {
    const center = (s: string) => {
      const vis = visLen(s);
      const lp = Math.max(0, Math.floor((inner - vis) / 2));
      return " ".repeat(lp) + s + " ".repeat(Math.max(0, inner - vis - lp));
    };
    const leftAlign = (s: string) => {
      const t = truncVis(s, inner - 2);
      return " " + t + " ".repeat(Math.max(0, inner - 1 - visLen(t)));
    };
    lines.push(bRow(" ".repeat(inner)));
    for (const m of MASCOT) lines.push(bRow(center(theme.accent(m.trim()))));
    lines.push(bRow(" ".repeat(inner)));
    lines.push(bRow(center(theme.bold(opts.greeting))));
    lines.push(bRow(" ".repeat(inner)));
    for (const tip of opts.tips) {
      lines.push(bRow(tip ? leftAlign(tip) : " ".repeat(inner)));
    }
    lines.push(bRow(" ".repeat(inner)));
  }

  lines.push(theme.border("╰" + "─".repeat(inner) + "╯"));
  lines.push("");
  lines.push(theme.dim(truncVis(opts.cwd, width - 1)));
  return lines.join("\n");
}

// ── Spinner ────────────────────────────────────────────────────────────────

export class Spinner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private frame = 0;
  private drawn = false;
  private startMs = 0;
  private label: string;
  private detail = "";

  constructor(verb: string) {
    this.label = `${verb}…`;
  }

  get running(): boolean {
    return this.timer !== null || this.drawn;
  }

  start(): void {
    if (!process.stdout.isTTY || this.timer !== null) return;
    if (this.startMs === 0) this.startMs = Date.now();
    this.render();
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % SPIN_FRAMES.length;
      this.redraw();
    }, 120);
    this.timer.unref?.();
  }

  restart(verb?: string): void {
    if (verb) this.label = `${verb}…`;
    this.detail = "";
    if (!this.running) {
      this.start();
    } else if (this.drawn && process.stdout.isTTY) {
      this.redraw();
    }
  }

  setLabel(label: string): void {
    if (this.label === label) return;
    this.label = label;
    if (this.drawn && process.stdout.isTTY) {
      this.redraw();
    }
  }

  setDetail(detail: string): void {
    this.detail = detail;
  }

  private elapsed(): string {
    const s = Math.floor((Date.now() - this.startMs) / 1000);
    return s > 0 ? `${s}s` : "";
  }

  private render(): void {
    const elapsed = this.elapsed();
    const metaParts: string[] = [];
    if (this.detail) metaParts.push(this.detail);
    if (elapsed) metaParts.push(elapsed);
    const suffix = metaParts.length > 0 ? theme.dim(` (${metaParts.join(", ")})`) : "";
    const glyph = SPIN_FRAMES[this.frame] ?? "✶";
    process.stdout.write(theme.accent(`${glyph} ${this.label}`) + suffix + "\n");
    this.drawn = true;
  }

  private redraw(): void {
    if (!this.drawn) return;
    process.stdout.write("\x1b[1A\x1b[0J");
    this.render();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.drawn && process.stdout.isTTY) {
      process.stdout.write("\x1b[1A\x1b[0J");
      this.drawn = false;
    }
  }

  printAbove(line: string): void {
    if (this.drawn && process.stdout.isTTY) {
      process.stdout.write("\x1b[1A\x1b[0J");
      console.log(line);
      this.render();
    } else {
      console.log(line);
    }
  }
}

// ── Per-session status & spinner controller ────────────────────────────────

export interface StatusController {
  readonly state: StatusState;
  getSpinner(): Spinner | null;
  setSpinner(spinner: Spinner | null): void;
  stopSpinner(): void;
  emit(line: string): void;
  syncBgTasks(): void;
  printStatusBar(): void;
  paintStatusBar(): void;
  pause(): void;
  resume(): void;
  startTimer(): void;
  stopTimer(): void;
}

export function createStatusController(
  getBgTaskCount?: () => number,
): StatusController {
  const state: StatusState = {
    model: "",
    mode: "interactive",
    contextPct: 0,
    cost: null,
    durationMs: 0,
    currentTool: null,
    bgTasks: 0,
    turnStart: 0,
    thinkingChars: 0,
  };
  let activeSpinner: Spinner | null = null;
  let statusTimer: ReturnType<typeof setInterval> | null = null;
  let statusPaused = false;

  const syncBgTasks = (): void => {
    if (getBgTaskCount) {
      state.bgTasks = getBgTaskCount();
    }
  };

  const stopTimer = (): void => {
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
  };

  return {
    state,
    getSpinner: () => activeSpinner,
    setSpinner: (spinner: Spinner | null) => {
      activeSpinner = spinner;
    },
    stopSpinner: () => {
      activeSpinner?.stop();
      activeSpinner = null;
    },
    emit: (line: string) => {
      if (activeSpinner) activeSpinner.printAbove(line);
      else console.log(line);
    },
    syncBgTasks,
    printStatusBar: () => {
      if (statusPaused || !process.stdout.isTTY) return;
      syncBgTasks();
      const cols = termCols();
      const bar = renderStatusBar({ theme, cols, ...state });
      process.stdout.write(bar + "\n");
    },
    paintStatusBar: () => {
      syncBgTasks();
      // In scrolling-REPL mode the status bar is printed cleanly before each prompt.
    },
    pause: () => {
      statusPaused = true;
      stopTimer();
    },
    resume: () => {
      statusPaused = false;
    },
    startTimer: () => {
      // No-op in scrolling-REPL mode; reprompt() prints the status bar cleanly.
    },
    stopTimer,
  };
}
