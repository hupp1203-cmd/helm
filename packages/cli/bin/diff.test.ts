import { describe, it, expect } from "vitest";
import { computeUnifiedDiff, renderUnifiedDiff } from "../src/diff.js";
import { buildTheme } from "../src/theme.js";

describe("diff", () => {
  it("computes standard unified diff hunks and returns empty for equal inputs", () => {
    expect(computeUnifiedDiff("a\nb\n", "a\nb\n", "f.ts")).toBe("");
    const diff = computeUnifiedDiff(
      "line1\nline2\nline3\nline4\n",
      "line1\nLINE2\nline3\nline4\nline5\n",
      "src/app.ts",
    );
    expect(diff).toContain("--- a/src/app.ts");
    expect(diff).toContain("+++ b/src/app.ts");
    expect(diff).toContain("@@ ");
    expect(diff).toContain("-line2");
    expect(diff).toContain("+LINE2");
    expect(diff).toContain("+line5");
  });

  it("renders colorized diff with ANSI codes and truncates beyond maxLines", () => {
    const t = buildTheme("truecolor");
    const longDiff = [
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,10 +1,10 @@",
      ...Array.from({ length: 12 }, (_, i) => `+added ${i}`),
    ].join("\n");
    const out = renderUnifiedDiff(longDiff, t, 6);
    expect(out).toMatch(/\x1b\[/);
    expect(out).toContain("… (9 more lines)");
  });

  it("falls back to summary diff for huge files (>2000 lines)", () => {
    const bigA = Array.from({ length: 2100 }, (_, i) => `row ${i}`).join("\n");
    const bigB = bigA + "\nextra\n";
    const diff = computeUnifiedDiff(bigA, bigB, "big.txt");
    expect(diff).toContain("diff summary");
  });
});
