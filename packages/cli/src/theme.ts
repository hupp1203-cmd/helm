// packages/cli/src/theme.ts

export type Painter = (s: string) => string;

export interface Theme {
  text: Painter;
  textMuted: Painter;
  border: Painter;
  borderMuted: Painter;
  accent: Painter;
  success: Painter;
  warning: Painter;
  error: Painter;
  info: Painter;
  user: Painter;
  assistant: Painter;
  tool: Painter;
  diffAdded: Painter;
  diffRemoved: Painter;
  diffContext: Painter;
  bold: Painter;
  dim: Painter;
  italic: Painter;
  reset: string;
}

export type ColorLevel = "truecolor" | "ansi256" | "ansi16" | "no-color";
export type ThemePreset = "dark" | "light" | "high-contrast" | "no-color";

export const VALID_THEME_PRESETS: readonly ThemePreset[] = [
  "dark",
  "light",
  "high-contrast",
  "no-color",
];

export function detectColorLevel(): ColorLevel {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return "no-color";
  if (process.env.FORCE_COLOR === "0") return "no-color";
  if (process.env.FORCE_COLOR === "1") return "ansi16";
  if (process.env.FORCE_COLOR === "2") return "ansi256";
  if (process.env.FORCE_COLOR === "3") return "truecolor";
  if (!process.stdout.isTTY) return "no-color";
  const term = process.env.TERM ?? "";
  if (term === "dumb") return "no-color";
  const ct = process.env.COLORTERM;
  if (ct === "truecolor" || ct === "24bit") return "truecolor";
  if (term.includes("256color")) return "ansi256";
  if (term) return "ansi16";
  return "no-color";
}

function tc(r: number, g: number, b: number): string {
  return `\x1b[38;2;${r};${g};${b}m`;
}
function a256(n: number): string {
  return `\x1b[38;5;${n}m`;
}
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";

function painter(open: string): Painter {
  return (s: string) => `${open}${s}${RESET}`;
}
const identity: Painter = (s) => s;

function makeNoColorTheme(): Theme {
  return {
    text: identity,
    textMuted: identity,
    border: identity,
    borderMuted: identity,
    accent: identity,
    success: identity,
    warning: identity,
    error: identity,
    info: identity,
    user: identity,
    assistant: identity,
    tool: identity,
    diffAdded: identity,
    diffRemoved: identity,
    diffContext: identity,
    bold: identity,
    dim: identity,
    italic: identity,
    reset: "",
  };
}

export function buildTheme(level?: ColorLevel, preset: ThemePreset = "dark"): Theme {
  const l = preset === "no-color" ? "no-color" : (level ?? detectColorLevel());

  if (l === "no-color") {
    return makeNoColorTheme();
  }

  if (preset === "light") {
    if (l === "truecolor") {
      return {
        text: identity,
        textMuted: painter(tc(75, 85, 99)),
        border: painter(tc(194, 65, 12)),
        borderMuted: painter(tc(156, 163, 175)),
        accent: painter(tc(194, 65, 12)),
        success: painter(tc(21, 128, 61)),
        warning: painter(tc(161, 98, 7)),
        error: painter(tc(185, 28, 28)),
        info: painter(tc(29, 78, 216)),
        user: painter(tc(109, 40, 217)),
        assistant: painter(tc(194, 65, 12)),
        tool: painter(tc(75, 85, 99)),
        diffAdded: painter(tc(21, 128, 61)),
        diffRemoved: painter(tc(185, 28, 28)),
        diffContext: painter(tc(75, 85, 99)),
        bold: painter(BOLD),
        dim: painter(DIM),
        italic: painter(ITALIC),
        reset: RESET,
      };
    }
    return {
      text: identity,
      textMuted: painter("\x1b[90m"),
      border: painter("\x1b[34m"),
      borderMuted: painter("\x1b[90m"),
      accent: painter("\x1b[34m"),
      success: painter("\x1b[32m"),
      warning: painter("\x1b[33m"),
      error: painter("\x1b[31m"),
      info: painter("\x1b[36m"),
      user: painter("\x1b[35m"),
      assistant: painter("\x1b[34m"),
      tool: painter("\x1b[90m"),
      diffAdded: painter("\x1b[32m"),
      diffRemoved: painter("\x1b[31m"),
      diffContext: painter("\x1b[90m"),
      bold: painter(BOLD),
      dim: painter(DIM),
      italic: painter(ITALIC),
      reset: RESET,
    };
  }

  if (preset === "high-contrast") {
    return {
      text: identity,
      textMuted: painter("\x1b[37m"),
      border: painter("\x1b[93m"),
      borderMuted: painter("\x1b[37m"),
      accent: painter("\x1b[1;93m"),
      success: painter("\x1b[1;92m"),
      warning: painter("\x1b[1;93m"),
      error: painter("\x1b[1;91m"),
      info: painter("\x1b[1;96m"),
      user: painter("\x1b[1;95m"),
      assistant: painter("\x1b[1;93m"),
      tool: painter("\x1b[96m"),
      diffAdded: painter("\x1b[1;92m"),
      diffRemoved: painter("\x1b[1;91m"),
      diffContext: painter("\x1b[37m"),
      bold: painter(BOLD),
      dim: identity,
      italic: painter(ITALIC),
      reset: RESET,
    };
  }

  if (l === "ansi16") {
    return {
      text: identity,
      textMuted: painter(DIM),
      border: painter("\x1b[33m"),
      borderMuted: painter(DIM),
      accent: painter("\x1b[33m"),
      success: painter("\x1b[32m"),
      warning: painter("\x1b[33m"),
      error: painter("\x1b[31m"),
      info: painter("\x1b[36m"),
      user: painter("\x1b[35m"),
      assistant: painter("\x1b[33m"),
      tool: painter(DIM),
      diffAdded: painter("\x1b[32m"),
      diffRemoved: painter("\x1b[31m"),
      diffContext: painter(DIM),
      bold: painter(BOLD),
      dim: painter(DIM),
      italic: painter(ITALIC),
      reset: RESET,
    };
  }

  if (l === "ansi256") {
    return {
      text: identity,
      textMuted: painter(a256(242)),
      border: painter(a256(208)),
      borderMuted: painter(a256(237)),
      accent: painter(a256(208)),
      success: painter(a256(76)),
      warning: painter(a256(178)),
      error: painter(a256(196)),
      info: painter(a256(75)),
      user: painter(a256(141)),
      assistant: painter(a256(208)),
      tool: painter(a256(242)),
      diffAdded: painter(a256(76)),
      diffRemoved: painter(a256(196)),
      diffContext: painter(a256(242)),
      bold: painter(BOLD),
      dim: painter(DIM),
      italic: painter(ITALIC),
      reset: RESET,
    };
  }

  // truecolor (dark default)
  return {
    text: identity,
    textMuted: painter(tc(107, 114, 128)),
    border: painter(tc(249, 115, 22)),
    borderMuted: painter(tc(55, 65, 81)),
    accent: painter(tc(249, 115, 22)),
    success: painter(tc(34, 197, 94)),
    warning: painter(tc(234, 179, 8)),
    error: painter(tc(239, 68, 68)),
    info: painter(tc(96, 165, 250)),
    user: painter(tc(167, 139, 250)),
    assistant: painter(tc(249, 115, 22)),
    tool: painter(tc(107, 114, 128)),
    diffAdded: painter(tc(34, 197, 94)),
    diffRemoved: painter(tc(239, 68, 68)),
    diffContext: painter(tc(107, 114, 128)),
    bold: painter(BOLD),
    dim: painter(DIM),
    italic: painter(ITALIC),
    reset: RESET,
  };
}

let activeThemeName: ThemePreset = detectColorLevel() === "no-color" ? "no-color" : "dark";
export const theme: Theme = buildTheme();

export function getActiveThemeName(): ThemePreset {
  return activeThemeName;
}

/** Mutate the shared `theme` object in place so all modules see live preset switches. */
export function setActiveTheme(preset: ThemePreset): ThemePreset {
  const next = buildTheme(preset === "no-color" ? "no-color" : detectColorLevel(), preset);
  Object.assign(theme, next);
  activeThemeName = preset;
  return activeThemeName;
}
