// packages/cli/src/sanitize.ts

const STRIP_PATTERNS = [
  // Device Control String (DCS): ESC P ... ST (or end)
  /\x1bP[\s\S]*?(?:\x1b\\|$)/g,
  // Application Program Command (APC): ESC _ ... ST (or end)
  /\x1b_[\s\S]*?(?:\x1b\\|$)/g,
  // Privacy Message (PM): ESC ^ ... ST (or end)
  /\x1b\^[\s\S]*?(?:\x1b\\|$)/g,
  // Start of String (SOS): ESC X ... ST (or end)
  /\x1bX[\s\S]*?(?:\x1b\\|$)/g,
  // OSC sequences: ESC ] ... BEL/ST (or unterminated end)
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g,
  // 8-bit C1 CSI sequences: 0x9b ... final byte
  /\x9b[0-?]*[ -/]*[@-~]/g,
  // Non-SGR CSI sequences (preserve valid SGR ending in 'm')
  /\x1b\[[0-?]*[ -/]*[@-ln-~]/g,
  // 2-byte ESC sequences (save/restore cursor, reverse index, reset, etc.)
  /\x1b[78DEHMNOZ=>c]/g,
];

export function sanitize(text: string): string {
  let out = text.replace(/\r\n/g, "\n").replace(/\r/g, "");
  for (const pat of STRIP_PATTERNS) {
    out = out.replace(pat, "");
  }
  return out;
}

export function isBinary(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0x00)) return true;
  let nonPrintable = 0;
  const sample = buf.subarray(0, 512);
  for (const b of sample) {
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) nonPrintable++;
  }
  return nonPrintable / sample.length > 0.3;
}

export interface CollapseResult {
  collapsed: boolean;
  text: string;
  summary: string;
}

const COLLAPSE_THRESHOLD = 200;
const PREVIEW_LINES = 5;

export function collapseOutput(text: string): CollapseResult {
  const lines = text.split("\n");
  if (lines.length <= COLLAPSE_THRESHOLD) {
    return { collapsed: false, text, summary: "" };
  }
  const preview = lines.slice(0, PREVIEW_LINES).join("\n");
  const summary = `└ 共 ${lines.length} 行 — 输入 /expand 查看全部`;
  return { collapsed: true, text: preview, summary };
}
