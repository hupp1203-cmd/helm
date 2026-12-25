// packages/cli/src/input-frame.ts
import type { Theme } from "./theme.js";

// Strip CSI, OSC, DCS/APC/PM/SOS, 8-bit C1 CSI/OSC, and 2-byte ESC sequences.
const ANSI_ESCAPE_RE =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x1b[P_^X][\s\S]*?(?:\x1b\\|\x9c|$)|\x9b[0-?]*[ -/]*[@-~]|\x9d[\s\S]*?(?:\x07|\x9c|$)|\x1b[()#*+\-./][ -~]|\x1b[@-Z\\-_78]/g;

const ANSI_PREFIX_RE =
  /^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x1b[P_^X][\s\S]*?(?:\x1b\\|\x9c|$)|\x9b[0-?]*[ -/]*[@-~]|\x9d[\s\S]*?(?:\x07|\x9c|$)|\x1b[()#*+\-./][ -~]|\x1b[@-Z\\-_78])/;

const ASCII_PRINTABLE_RE = /^[\x20-\x7e]*$/;
const EMOJI_PRESENTATION_RE = /^\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const ZERO_WIDTH_ONLY_RE = /^[\p{Mark}\p{Format}\u00ad\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]+$/u;

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Remove ANSI / VT terminal escape sequences from a string. */
export function stripAnsi(str: string): string {
  if (!str || (!str.includes("\x1b") && !str.includes("\x9b") && !str.includes("\x9d"))) {
    return str;
  }
  return str.replace(ANSI_ESCAPE_RE, "");
}

function isFullwidthCodePoint(cp: number): boolean {
  if (cp < 0x1100) return false;
  return (
    cp <= 0x115f || // Hangul Jamo initial consonants
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals .. CJK Symbols (excluding U+303F)
    (cp >= 0x3040 && cp <= 0x4dbf) || // Hiragana, Katakana, Bopomofo, CJK Ext A
    (cp >= 0x4e00 && cp <= 0xa4cf) || // CJK Unified Ideographs, Yi
    (cp >= 0xa960 && cp <= 0xa97c) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility Forms & Small Form Variants
    (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Symbol Variants
    (cp >= 0x1b000 && cp <= 0x1b0ff) || // Kana Supplement
    cp === 0x1f004 || // Mahjong Tile Red Dragon
    cp === 0x1f0cf || // Playing Card Black Joker
    cp === 0x1f18e ||
    (cp >= 0x1f191 && cp <= 0x1f19a) ||
    (cp >= 0x1f200 && cp <= 0x1f2ff) || // Enclosed Ideographic Supplement
    (cp >= 0x20000 && cp <= 0x2fffd) || // SIP (CJK Ext B..F)
    (cp >= 0x30000 && cp <= 0x3fffd)    // TIP (CJK Ext G..)
  );
}

function graphemeWidth(grapheme: string): number {
  if (!grapheme) return 0;
  const cp = grapheme.codePointAt(0)!;
  // Control characters (C0, DEL, C1)
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Pure combining marks / zero-width format characters
  if (ZERO_WIDTH_ONLY_RE.test(grapheme)) return 0;
  // Regional indicator flags (e.g. 🇺🇸)
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 2;
  // Keycap emoji sequences (e.g. 1️⃣)
  if (grapheme.includes("\u20e3")) return 2;
  // Emoji with explicit emoji presentation selector (VS16) or ZWJ sequence
  if (
    (grapheme.includes("\ufe0f") || grapheme.includes("\u200d")) &&
    EXTENDED_PICTOGRAPHIC_RE.test(grapheme)
  ) {
    return 2;
  }
  // Characters with default Emoji_Presentation (😀, 🚀, ✅, etc.)
  if (EMOJI_PRESENTATION_RE.test(grapheme)) return 2;
  return isFullwidthCodePoint(cp) ? 2 : 1;
}

/**
 * Calculate the visual column width of a string in a terminal, ignoring ANSI
 * escape sequences and accounting for wide CJK/fullwidth/emoji graphemes and
 * zero-width combining marks.
 */
export function displayWidth(str: string): number {
  const clean = stripAnsi(str);
  if (clean.length === 0) return 0;
  if (ASCII_PRINTABLE_RE.test(clean)) return clean.length;

  let width = 0;
  if (graphemeSegmenter) {
    for (const { segment } of graphemeSegmenter.segment(clean)) {
      width += graphemeWidth(segment);
    }
  } else {
    for (const ch of clean) {
      width += graphemeWidth(ch);
    }
  }
  return width;
}

export interface InputFrameLineInfo {
  /** Visual display width of the prompt prefix (e.g. displayWidth(rl.getPrompt())). */
  promptWidth: number;
  /** Current readline buffer text. */
  line: string;
  /** Character index of the cursor within `line` (0..line.length). */
  cursor: number;
}

export type InputFrameLineSource = () => InputFrameLineInfo;

export interface WrappedLayout {
  /** 0-indexed row of the cursor relative to the input's first row. */
  cursorRow: number;
  /** 0-indexed column of the cursor (0..cols-1). */
  cursorCol: number;
  /** 0-indexed last row occupied by the prompt + full input line. */
  endRow: number;
  /** 0-indexed column immediately after the last character of input. */
  endCol: number;
}

export interface InputFrameCloseOptions {
  /**
   * Set to true when calling `close()` after readline has already emitted
   * `\r\n` on Enter (e.g. inside `rl.on("line")`), so the terminal cursor is
   * already positioned on the row below the submitted input.
   */
  afterNewline?: boolean;
}

export interface InputFrameOutputStream {
  readonly isTTY?: boolean;
  readonly columns?: number;
  write(chunk: string): boolean | void;
  on?(event: "resize", listener: () => void): unknown;
  off?(event: "resize", listener: () => void): unknown;
}

export interface InputFrameInputStream {
  on(event: "keypress", listener: () => void): unknown;
  off(event: "keypress", listener: () => void): unknown;
}

export interface InputFrameOptions {
  lineSource?: InputFrameLineSource;
  output?: InputFrameOutputStream;
  input?: InputFrameInputStream;
}

/**
 * Compute wrapped row/column coordinates for the cursor and end of input on a
 * terminal of `cols` columns, handling ANSI escapes, embedded newlines, wide
 * CJK/emoji characters (including right-margin wrap when a 2-col glyph won't
 * fit in the final column), and Node readline's exact-margin wrap semantics.
 */
export function measureInputLayout(info: InputFrameLineInfo, cols: number): WrappedLayout {
  const safeCols = Math.max(1, Math.floor(cols));
  const promptW = Math.max(0, Math.floor(info.promptWidth));
  const line = info.line ?? "";
  const safeCursor = Math.max(0, Math.min(info.cursor ?? line.length, line.length));

  let row = Math.floor(promptW / safeCols);
  let col = promptW % safeCols;
  let cursorRow = row;
  let cursorCol = col;
  let cursorCaptured = safeCursor === 0;

  const advanceSegment = (segment: string, origIndex: number): void => {
    if (!cursorCaptured && origIndex >= safeCursor) {
      cursorRow = row;
      cursorCol = col;
      cursorCaptured = true;
    }
    if (segment === "\n" || segment === "\r\n") {
      row += 1;
      col = 0;
      return;
    }
    if (segment === "\r") {
      col = 0;
      return;
    }
    const w = graphemeWidth(segment);
    if (w === 0) return;
    if (w > safeCols) {
      if (col > 0) {
        row += 1;
        col = 0;
      }
      row += 1;
      col = 0;
      return;
    }
    if (col + w > safeCols) {
      row += 1;
      col = 0;
    }
    col += w;
    if (col >= safeCols) {
      row += 1;
      col = 0;
    }
  };

  let pos = 0;
  while (pos < line.length) {
    const ch = line.charCodeAt(pos);
    if (ch === 0x1b || ch === 0x9b || ch === 0x9d) {
      if (!cursorCaptured && pos >= safeCursor) {
        cursorRow = row;
        cursorCol = col;
        cursorCaptured = true;
      }
      const escMatch = ANSI_PREFIX_RE.exec(line.slice(pos));
      if (escMatch) {
        pos += escMatch[0].length;
        continue;
      }
      pos += 1;
      continue;
    }

    // Collect plain run until next potential escape sequence
    let nextEsc = line.length;
    for (let k = pos; k < line.length; k++) {
      const c = line.charCodeAt(k);
      if (c === 0x1b || c === 0x9b || c === 0x9d) {
        nextEsc = k;
        break;
      }
    }
    const run = line.slice(pos, nextEsc);
    if (graphemeSegmenter) {
      for (const { segment, index } of graphemeSegmenter.segment(run)) {
        advanceSegment(segment, pos + index);
      }
    } else {
      let offset = 0;
      for (const glyph of run) {
        advanceSegment(glyph, pos + offset);
        offset += glyph.length;
      }
    }
    pos = nextEsc;
  }

  if (!cursorCaptured) {
    cursorRow = row;
    cursorCol = col;
  }

  return { cursorRow, cursorCol, endRow: row, endCol: col };
}

export class InputFrame {
  private active = false;
  private repaintTimer: ReturnType<typeof setImmediate> | null = null;
  private theme: Theme;
  private lineSource: InputFrameLineSource | null = null;
  private customOutput?: InputFrameOutputStream;
  private customInput?: InputFrameInputStream;
  /** 0-indexed row (relative to input row 0) where the bottom border was last painted. */
  private lastBottomRow: number | null = null;
  private lastInputRows = 1;

  constructor(theme: Theme, opts?: InputFrameOptions) {
    this.theme = theme;
    if (opts?.lineSource) this.lineSource = opts.lineSource;
    if (opts?.output) this.customOutput = opts.output;
    if (opts?.input) this.customInput = opts.input;
  }

  private out(): InputFrameOutputStream {
    return this.customOutput ?? process.stdout;
  }

  private inp(): InputFrameInputStream {
    return this.customInput ?? process.stdin;
  }

  private termCols(): number {
    const cols = this.out().columns;
    return typeof cols === "number" && cols > 0 ? cols : 80;
  }

  private frameWidth(): number {
    const cols = this.termCols();
    return cols <= 1 ? 1 : cols - 1;
  }

  private frameRule(): string {
    return this.theme.border("─".repeat(this.frameWidth()));
  }

  private cancelPendingPaint(): void {
    if (this.repaintTimer !== null) {
      clearImmediate(this.repaintTimer);
      this.repaintTimer = null;
    }
  }

  /** Provide current prompt width, line text, and cursor index for wrapped-input rendering. */
  setLineSource(source: InputFrameLineSource | null): void {
    this.lineSource = source;
  }

  /** Whether the frame is currently active. */
  get isActive(): boolean {
    return this.active;
  }

  /** 0-indexed row (relative to input start row) where the bottom border is currently painted, or null. */
  get bottomRow(): number | null {
    return this.lastBottomRow;
  }

  /** Number of terminal rows occupied by the most recently rendered input (at least 1). */
  get inputRowCount(): number {
    return this.lastInputRows;
  }

  private readonly schedulePaint = () => {
    if (!this.active || this.repaintTimer !== null) return;
    this.repaintTimer = setImmediate(() => {
      this.repaintTimer = null;
      this.paintBottom();
    });
  };

  attach(): void {
    const out = this.out();
    if (!out.isTTY) return;
    this.inp().on("keypress", this.schedulePaint);
    out.on?.("resize", this.schedulePaint);
  }

  detach(): void {
    this.cancelPendingPaint();
    this.inp().off("keypress", this.schedulePaint);
    this.out().off?.("resize", this.schedulePaint);
  }

  open(prompt: () => void): void {
    const out = this.out();
    if (!out.isTTY) {
      prompt();
      return;
    }
    this.cancelPendingPaint();
    this.lastBottomRow = null;
    this.lastInputRows = 1;
    out.write(this.frameRule() + "\n");
    out.write("\n\x1b[1A");
    prompt();
    this.active = true;
    this.paintBottom();
  }

  /**
   * Deactivate the frame and cleanly erase the bottom border so wrapped input
   * never retains orphaned `───` fragments.
   *
   * Pass `{ afterNewline: true }` when calling from `rl.on("line")` after
   * Node readline has already emitted `\r\n` onto the row below the input.
   */
  close(opts?: InputFrameCloseOptions): void {
    this.cancelPendingPaint();
    const wasActive = this.active;
    const prevBottomRow = this.lastBottomRow;
    this.active = false;
    this.lastBottomRow = null;

    const out = this.out();
    if (!out.isTTY || (!wasActive && prevBottomRow === null)) return;
    if (prevBottomRow === null) return;

    if (opts?.afterNewline) {
      out.write("\r\x1b[0J");
      return;
    }

    if (!this.lineSource) {
      out.write("\x1b7\x1b[1B\r\x1b[0J\x1b8");
      return;
    }

    const layout = measureInputLayout(this.lineSource(), this.termCols());
    this.lastInputRows = layout.endRow + 1;

    if (prevBottomRow > layout.endRow) {
      const downToClear = layout.endRow + 1 - layout.cursorRow;
      const seq =
        `\x1b[${downToClear}B\r\x1b[0J` +
        `\x1b[1A\r` +
        (layout.endCol > 0 ? `\x1b[${layout.endCol}C` : "");
      out.write(seq);
    } else if (prevBottomRow === layout.endRow) {
      const downToEnd = layout.endRow - layout.cursorRow;
      let seq = "";
      if (downToEnd > 0) seq += `\x1b[${downToEnd}B`;
      seq += "\r" + (layout.endCol > 0 ? `\x1b[${layout.endCol}C` : "") + "\x1b[0K";
      out.write(seq);
    } else {
      const downToEnd = layout.endRow - layout.cursorRow;
      if (downToEnd > 0 || layout.cursorCol !== layout.endCol) {
        let seq = "";
        if (downToEnd > 0) seq += `\x1b[${downToEnd}B`;
        seq += "\r" + (layout.endCol > 0 ? `\x1b[${layout.endCol}C` : "");
        out.write(seq);
      }
    }
  }

  repaint(): void {
    this.paintBottom();
  }

  resume(): void {
    if (!this.out().isTTY) return;
    this.lastBottomRow = null;
    this.active = true;
    this.paintBottom();
  }

  /**
   * Re-draw the top rule after a paste collapse.
   * Writes the top rule followed by a newline so the cursor lands on the input
   * row, ready for readline's _refreshLine to render the prompt there.
   * Does NOT reserve the bottom rule row (that row already exists from the
   * previous open() call).
   */
  redrawTopRule(): void {
    const out = this.out();
    if (!out.isTTY) return;
    this.lastBottomRow = null;
    out.write(this.frameRule() + "\n");
    this.active = true;
  }

  private paintBottom(): void {
    const out = this.out();
    if (!this.active || !out.isTTY) return;

    if (!this.lineSource) {
      out.write("\x1b7\x1b[1B\r\x1b[0J" + this.frameRule() + "\x1b8");
      this.lastBottomRow = 1;
      this.lastInputRows = 1;
      return;
    }

    const layout = measureInputLayout(this.lineSource(), this.termCols());
    const targetBottomRow = layout.endRow + 1;
    const deltaToTarget = targetBottomRow - layout.cursorRow;

    let seq = "";

    // If wrapped input just spilled onto the row where the previous bottom
    // border lived, erase any trailing `───` chars after endCol without
    // touching the user's wrapped text on that row.
    if (this.lastBottomRow !== null && this.lastBottomRow === layout.endRow) {
      const downToEnd = layout.endRow - layout.cursorRow;
      if (downToEnd > 0) {
        seq += `\x1b[${downToEnd}B`;
      }
      seq += "\r" + (layout.endCol > 0 ? `\x1b[${layout.endCol}C` : "") + "\x1b[0K\n";
    } else {
      // Use LF so the terminal scrolls when wrapped input reaches the bottom
      // row of the viewport; moving back up deltaToTarget rows always restores
      // cursorRow accurately whether or not scrolling occurred.
      seq += "\n".repeat(deltaToTarget);
    }

    // Clear targetBottomRow and any stale lower border rows (e.g. after input
    // shrank or terminal resized), then draw the bottom border.
    seq += "\r\x1b[0J" + this.frameRule();

    // Restore cursor to (cursorRow, cursorCol).
    seq += `\x1b[${deltaToTarget}A\r` + (layout.cursorCol > 0 ? `\x1b[${layout.cursorCol}C` : "");

    out.write(seq);
    this.lastBottomRow = targetBottomRow;
    this.lastInputRows = layout.endRow + 1;
  }
}

