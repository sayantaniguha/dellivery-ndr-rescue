import { describe, expect, it } from "vitest";
import { llmCostInr } from "./costs.js";

describe("llmCostInr", () => {
  it("prices Gemini Flash-Lite tokens in rupees", () => {
    // 1M in at $0.30 + 1M out at $2.50 = $2.80, at ₹92 to the dollar
    expect(llmCostInr("gemini-3.5-flash-lite", 1e6, 1e6)).toBeCloseTo(257.6, 6);
    // a typical read: ~600 tokens in, ~20 out
    expect(llmCostInr("gemini-3.5-flash-lite", 600, 20)).toBeLessThan(0.03);
  });

  it("never prices an unknown model as free", () => {
    expect(llmCostInr("some-new-model", 1000, 100)).toBeGreaterThan(llmCostInr("gemini-3.5-flash-lite", 1000, 100));
  });
});
