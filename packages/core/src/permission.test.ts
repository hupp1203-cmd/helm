import { describe, it, expect } from "vitest";
import { RiskLevel, riskAtOrBelow } from "./permission.js";

describe("RiskLevel", () => {
  it("has four levels", () => {
    expect(RiskLevel.LOW).toBe("LOW");
    expect(RiskLevel.MEDIUM).toBe("MEDIUM");
    expect(RiskLevel.HIGH).toBe("HIGH");
    expect(RiskLevel.CRITICAL).toBe("CRITICAL");
  });
});

describe("riskAtOrBelow", () => {
  it("compares defined risk levels correctly", () => {
    expect(riskAtOrBelow(RiskLevel.LOW, RiskLevel.MEDIUM)).toBe(true);
    expect(riskAtOrBelow(RiskLevel.MEDIUM, RiskLevel.MEDIUM)).toBe(true);
    expect(riskAtOrBelow(RiskLevel.HIGH, RiskLevel.MEDIUM)).toBe(false);
    expect(riskAtOrBelow(RiskLevel.CRITICAL, RiskLevel.CRITICAL)).toBe(true);
  });

  it("never auto-approves undefined riskLevel even at CRITICAL threshold", () => {
    expect(riskAtOrBelow(undefined, RiskLevel.LOW)).toBe(false);
    expect(riskAtOrBelow(undefined, RiskLevel.MEDIUM)).toBe(false);
    expect(riskAtOrBelow(undefined, RiskLevel.HIGH)).toBe(false);
    expect(riskAtOrBelow(undefined, RiskLevel.CRITICAL)).toBe(false);
  });
});
