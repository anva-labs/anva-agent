import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { parseSlashCommand, TelegramApi, TelegramApiError } from "./index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function hangingFetch(_input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("telegram helpers", () => {
  it("parses slash commands and ignores plain text", () => {
    expect(parseSlashCommand("/new")).toEqual({ command: "new", args: "" });
    expect(parseSlashCommand("/MODEL@my_anva_bot gpt-5")).toEqual({
      command: "model",
      args: "gpt-5",
    });
    expect(parseSlashCommand("  /usage  ")).toEqual({ command: "usage", args: "" });
    expect(parseSlashCommand("hello /new")).toBeNull();
  });
});

describe("TelegramApi timeouts and 429 retry", () => {
  it("aborts hanging JSON and file requests on client timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anva-tg-timeout-"));
    tempDirs.push(dir);

    const api = new TelegramApi({
      token: "test-token",
      fetchImpl: hangingFetch,
      requestTimeoutMs: 25,
      fileTimeoutMs: 25,
    });

    await expect(api.getMe()).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(api.downloadFile("photos/a.jpg", join(dir, "a.jpg"))).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });

  it("retries outbound JSON and multipart calls on 429 retry_after, but skips retry on getUpdates and excessive waits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anva-tg-retry-"));
    tempDirs.push(dir);
    const filePath = join(dir, "note.txt");
    writeFileSync(filePath, "hello");

    const sleptMs: number[] = [];
    let calls = 0;
    const api = new TelegramApi({
      token: "test-token",
      sleep: async (ms) => {
        sleptMs.push(ms);
      },
      fetchImpl: async (url) => {
        calls += 1;
        const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (href.endsWith("/sendRichMessage") && calls === 1) {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 2",
              parameters: { retry_after: 2 },
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        if (href.endsWith("/sendDocument") && calls === 3) {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 1",
              parameters: { retry_after: 1 },
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        if (href.endsWith("/getUpdates")) {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 1",
              parameters: { retry_after: 1 },
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        if (href.endsWith("/sendMessage")) {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 60",
              parameters: { retry_after: 60 },
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        return Response.json({
          ok: true,
          result: { message_id: calls, chat: { id: 1, type: "private" }, date: 0 },
        });
      },
    });

    const msg = await api.sendRichMessage({ chatId: "1", markdown: "hi" });
    expect(msg.message_id).toBe(2);

    const fileMsg = await api.sendSmartFile({ chatId: "1", filePath });
    expect(fileMsg.message_id).toBe(4);
    expect(sleptMs).toEqual([2000, 1000]);

    // getUpdates delegates 429 backoff to pollLoop instead of retrying inside TelegramApi
    await expect(api.getUpdates({ timeoutSec: 1 })).rejects.toBeInstanceOf(TelegramApiError);
    expect(sleptMs).toEqual([2000, 1000]);

    // Excessive retry_after fails fast without sleeping
    await expect(api.sendMessage({ chatId: "1", text: "hi" })).rejects.toBeInstanceOf(
      TelegramApiError,
    );
    expect(sleptMs).toEqual([2000, 1000]);
  });
});
