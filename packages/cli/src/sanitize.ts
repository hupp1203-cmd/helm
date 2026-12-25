// packages/cli/src/sanitize.ts

const STRIP_PATTERNS = [
  // Device Control String (DCS): ESC P or 0x90 ... ST (ESC \ / 0x9c) or end
  /(?:\x1bP|\x90)[\s\S]*?(?:\x1b\\|\x9c|$)/g,
  // Application Program Command (APC): ESC _ or 0x9f ... ST or end
  /(?:\x1b_|\x9f)[\s\S]*?(?:\x1b\\|\x9c|$)/g,
  // Privacy Message (PM): ESC ^ or 0x9e ... ST or end
  /(?:\x1b\^|\x9e)[\s\S]*?(?:\x1b\\|\x9c|$)/g,
  // Start of String (SOS): ESC X or 0x98 ... ST or end
  /(?:\x1bX|\x98)[\s\S]*?(?:\x1b\\|\x9c|$)/g,
  // OSC sequences: ESC ] or 0x9d ... BEL / ST (ESC \ / 0x9c) or unterminated end
  /(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g,
  // 8-bit C1 CSI sequences (complete or truncated at end): 0x9b ... final byte
  /\x9b[0-?]*[ -/]*(?:[@-~]|$)/g,
  // Non-SGR CSI sequences (preserve valid SGR ending in 'm')
  /\x1b\[[0-?]*[ -/]*[@-ln-~]/g,
  // Private-parameter or intermediate-byte CSI ending in 'm' (e.g. modifyOtherKeys \x1b[>4;2m, \x1b[?4m)
  /\x1b\[[0-?]*[<=>?][0-?]*[ -/]*m/g,
  /\x1b\[[0-?]*[ -/]+m/g,
  // Truncated / unterminated trailing CSI sequence
  /\x1b\[[0-?]*[ -/]*$/g,
  // 3-byte charset / DEC sequences (e.g. ESC ( 0 line-drawing, ESC # 8 DECALN)
  /\x1b[()#*+\-./][ -~]/g,
  // 2-byte ESC sequences (save/restore cursor, reverse index, reset, etc.)
  /\x1b[78DEHMNOZ=>c\\~}|]/g,
  // Stray bare ESC not starting a valid SGR sequence
  /\x1b(?!\[[0-9;:]*m)/g,
  // Dangerous C0/DEL control bytes (preserve \t = 0x09, \n = 0x0a, ESC = 0x1b)
  /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g,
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
