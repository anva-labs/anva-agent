import { describe, expect, it } from "vite-plus/test";
import { parseRunAt } from "./automation.ts";

describe("parseRunAt", () => {
  it("passes through epoch milliseconds", () => {
    expect(parseRunAt("1797105600000")).toBe(1797105600000);
  });

  it("honors an explicit Z suffix", () => {
    expect(parseRunAt("2026-12-12T20:00:00Z")).toBe(Date.parse("2026-12-12T20:00:00Z"));
  });

  it("honors an explicit numeric offset", () => {
    expect(parseRunAt("2026-12-12T20:00:00+08:00")).toBe(Date.parse("2026-12-12T12:00:00Z"));
    expect(parseRunAt("2026-12-12T20:00:00+0800")).toBe(Date.parse("2026-12-12T12:00:00Z"));
  });

  it("interprets naive timestamps in the given IANA timezone", () => {
    expect(parseRunAt("2026-12-12T20:00:00", "Asia/Shanghai")).toBe(
      Date.parse("2026-12-12T12:00:00Z"),
    );
  });

  it("handles timezones with non-hour offsets", () => {
    expect(parseRunAt("2026-12-12T20:00:00", "Asia/Kathmandu")).toBe(
      Date.parse("2026-12-12T14:15:00Z"),
    );
  });

  it("preserves milliseconds on naive timestamps", () => {
    expect(parseRunAt("2026-12-12T20:00:00.250", "Asia/Shanghai")).toBe(
      Date.parse("2026-12-12T12:00:00.250Z"),
    );
    expect(parseRunAt("2026-12-12T20:00:00.250")).toBe(Date.parse("2026-12-12T20:00:00.250Z"));
  });

  it("accepts a space separator between date and time", () => {
    expect(parseRunAt("2026-12-12 20:00:00", "Asia/Shanghai")).toBe(
      Date.parse("2026-12-12T12:00:00Z"),
    );
  });

  it("interprets naive timestamps as UTC when no timezone is given", () => {
    expect(parseRunAt("2026-12-12T20:00:00")).toBe(Date.parse("2026-12-12T20:00:00Z"));
  });

  it("treats date-only values as midnight in the target timezone", () => {
    expect(parseRunAt("2026-12-12", "Asia/Shanghai")).toBe(Date.parse("2026-12-11T16:00:00Z"));
  });

  it("respects DST transitions", () => {
    expect(parseRunAt("2026-07-01T12:00:00", "America/New_York")).toBe(
      Date.parse("2026-07-01T16:00:00Z"),
    );
    expect(parseRunAt("2026-01-01T12:00:00", "America/New_York")).toBe(
      Date.parse("2026-01-01T17:00:00Z"),
    );
  });

  it("rejects invalid timestamps and timezones", () => {
    expect(() => parseRunAt("not-a-time")).toThrow();
    expect(() => parseRunAt("2026-12-12T20:00:00", "Not/AZone")).toThrow();
  });
});
