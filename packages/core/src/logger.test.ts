import { describe, expect, it } from "vite-plus/test";
import { AnvaError } from "./errors.ts";
import { createStderrLogger, formatErrorLogLine, redactSecrets } from "./logger.ts";

describe("daemon stderr logger", () => {
  it("redacts Telegram bot tokens and Bearer tokens without altering normal paths", () => {
    expect(
      redactSecrets(
        "GET https://api.telegram.org/bot123456:AAH_xyz-99/getUpdates failed; file https://api.telegram.org/file/bot123456:AAH_xyz-99/photos/a.jpg",
      ),
    ).toBe(
      "GET https://api.telegram.org/bot[REDACTED]/getUpdates failed; file https://api.telegram.org/file/bot[REDACTED]/photos/a.jpg",
    );

    expect(redactSecrets("http://127.0.0.1:8081/prefix/botlocal-test-token/sendMessage?ok=1")).toBe(
      "http://127.0.0.1:8081/prefix/bot[REDACTED]/sendMessage?ok=1",
    );

    expect(redactSecrets("path /bot98765:AbC_123/getMe and /file/bot98765:AbC_123/doc.pdf")).toBe(
      "path /bot[REDACTED]/getMe and /file/bot[REDACTED]/doc.pdf",
    );

    expect(redactSecrets("Authorization: Bearer super_secret_token_value")).toBe(
      "Authorization: Bearer [REDACTED]",
    );

    expect(redactSecrets("Failed reading /home/admin/bots/config.json")).toBe(
      "Failed reading /home/admin/bots/config.json",
    );
  });

  it("formats structured JSONL error lines for AnvaError, API errors, and unexpected Errors with redaction", () => {
    const fixedNow = () => new Date("2026-12-29T02:00:00.000Z");

    const anvaLine = JSON.parse(
      formatErrorLogLine(
        "thread.parent_notice_failed",
        new AnvaError("harness_open_failed", "Failed to open session", 502),
        { threadId: "th_parent", noticeCount: 2, omitted: undefined },
        fixedNow,
      ),
    ) as Record<string, unknown>;
    expect(anvaLine).toEqual({
      ts: "2026-12-29T02:00:00.000Z",
      level: "error",
      event: "thread.parent_notice_failed",
      threadId: "th_parent",
      noticeCount: 2,
      error: "Failed to open session",
      code: "harness_open_failed",
      status: 502,
    });

    const apiError = Object.assign(new Error("Bad Request: chat not found"), {
      name: "TelegramApiError",
      status: 400,
      errorCode: 400,
    });
    const tgLine = JSON.parse(
      formatErrorLogLine("channel.turn_failed", apiError, { connectionId: "ch_1" }, fixedNow),
    ) as Record<string, unknown>;
    expect(tgLine).toEqual({
      ts: "2026-12-29T02:00:00.000Z",
      level: "error",
      event: "channel.turn_failed",
      connectionId: "ch_1",
      error: "Bad Request: chat not found",
      errorName: "TelegramApiError",
      status: 400,
      errorCode: 400,
    });

    const cause = Object.assign(
      new Error("connect failed for https://api.telegram.org/bot111:SECRET/getUpdates"),
      { code: "ECONNREFUSED" },
    );
    const netError = new TypeError(
      "fetch failed: https://api.telegram.org/bot111:SECRET/getUpdates",
      { cause },
    );
    const lines: string[] = [];
    const logger = createStderrLogger({
      write: (line) => lines.push(line),
      now: fixedNow,
    });
    logger.error("telegram.poll_failed", netError, {
      connectionId: "ch_1",
      url: "https://api.telegram.org/bot111:SECRET/getUpdates",
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("111:SECRET");
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.event).toBe("telegram.poll_failed");
    expect(parsed.errorName).toBe("TypeError");
    expect(parsed.error).toBe("fetch failed: https://api.telegram.org/bot[REDACTED]/getUpdates");
    expect(parsed.url).toBe("https://api.telegram.org/bot[REDACTED]/getUpdates");
    expect(parsed.cause).toBe(
      "ECONNREFUSED: connect failed for https://api.telegram.org/bot[REDACTED]/getUpdates",
    );
    expect(typeof parsed.stack).toBe("string");
    expect(parsed.stack).not.toContain("111:SECRET");
  });

  it("never throws if the underlying stderr writer fails", () => {
    const logger = createStderrLogger({
      write: () => {
        throw new Error("EPIPE");
      },
    });
    expect(() => logger.error("daemon.test", new Error("boom"))).not.toThrow();
  });
});
