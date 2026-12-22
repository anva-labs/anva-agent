import { describe, expect, it } from "vite-plus/test";
import { formatRemainingPercent, normalizeUsageWindowLabel } from "./oar-adapter.ts";

describe("oar-adapter usage helpers", () => {
  it("normalizes usage window labels and computes remaining percentage", () => {
    expect(normalizeUsageWindowLabel("Gemini Models · Weekly Limit Remaining")).toBe(
      "Gemini Models · Weekly Limit",
    );
    expect(normalizeUsageWindowLabel("Remaining")).toBe("Limit");
    expect(normalizeUsageWindowLabel("5 hours")).toBe("5 hours");

    expect(formatRemainingPercent(0)).toBe(100);
    expect(formatRemainingPercent(0.3)).toBe(70);
    expect(formatRemainingPercent(1)).toBe(0);
    expect(formatRemainingPercent(-0.2)).toBe(100);
    expect(formatRemainingPercent(1.5)).toBe(0);
  });
});
