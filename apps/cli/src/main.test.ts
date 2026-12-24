import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannelRouter } from "@anva/channels";
import {
  createAnvaApp,
  type HarnessAdapter,
  type HarnessOpenOptions,
  type HarnessSessionCallbacks,
  type HarnessSessionHandle,
  type ThreadReadResult,
} from "@anva/core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { runCli } from "./main.ts";

function createMockHarness(holdTurns?: Promise<void>): HarnessAdapter {
  let seq = 0;
  return {
    has: (harnessId) => harnessId === "mock",
    refusesEnv: () => false,
    catalog: () =>
      Promise.resolve([
        {
          id: "mock",
          name: "Mock",
          installed: true,
          noEnv: false,
          auth: { kind: "signed_in", account: "local" },
          usage: {
            rateLimited: false,
            windows: [{ label: "Gemini Models · Weekly Limit", usedRatio: 0.3 }],
          },
        },
      ]),
    probe: () =>
      Promise.resolve({
        id: "mock",
        name: "Mock",
        installed: true,
        noEnv: false,
        auth: { kind: "signed_in", account: "local" },
      }),
    models: () =>
      Promise.resolve({
        kind: "ok",
        models: [
          {
            id: "mock-1",
            name: "Mock 1",
            isDefault: true,
            effortLevels: ["low", "medium", "high", "xhigh"],
            defaultEffort: "medium",
          },
          {
            id: "mock-2",
            name: "Mock 2",
            effortLevels: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
      }),
    open: (options: HarnessOpenOptions, callbacks: HarnessSessionCallbacks) => {
      seq += 1;
      const sessionId = options.resume ?? `mock-session-${seq}`;
      const queued: string[] = [];
      let running = false;
      const deliverReply = (text: string) => {
        callbacks.onTextDelta(`reply:${text}`);
        callbacks.onTurnEnded({ kind: "completed" });
      };
      const handle: HarnessSessionHandle = {
        id: sessionId,
        noEnv: false,
        supportsImages: true,
        deliver: (text: string) => {
          if (running) {
            queued.push(text);
            return Promise.resolve("queued");
          }
          running = true;
          queueMicrotask(async () => {
            if (holdTurns) {
              await holdTurns;
            }
            deliverReply(text);
            for (const followUp of queued.splice(0)) {
              deliverReply(followUp);
            }
            running = false;
          });
          return Promise.resolve("prompted");
        },
        abort: () => Promise.resolve(),
        dispose: () => Promise.resolve(),
        contextUsage: () => null,
        activeModel: () => options.model ?? "mock-1",
        activeEffort: () => options.effort ?? null,
        isRunning: () => running,
      };
      return Promise.resolve(handle);
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

describe("@anva/cli", () => {
  it("prints version and citty usage help", async () => {
    const ver = await runCli(["--version"]);
    expect(ver.exitCode).toBe(0);
    expect(ver.stdout).toBe("0.0.1");

    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("anva");
    expect(help.stdout).toContain("ask");
    expect(help.stdout).toContain("agent");
    expect(help.stdout).toContain("channel");

    const agentHelp = await runCli(["agent", "--help"]);
    expect(agentHelp.exitCode).toBe(0);
    expect(agentHelp.stdout).toContain("env");
  });

  it("manages per-agent .env locally without a running daemon", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-cli-env-"));
    cleanups.push(async () => {
      rmSync(home, { recursive: true, force: true });
    });
    const env = { ...process.env, ANVA_HOME: home };

    const setRes = await runCli(
      ["agent", "env", "set", "coder", "TELEGRAM_BOT_TOKEN", "123:abc"],
      env,
    );
    expect(setRes.exitCode).toBe(0);

    const listRes = await runCli(["agent", "env", "list", "coder", "--json"], env);
    expect(listRes.exitCode).toBe(0);
    expect(JSON.parse(listRes.stdout)).toEqual({
      slug: "coder",
      names: ["TELEGRAM_BOT_TOKEN"],
    });

    const unsetRes = await runCli(["agent", "env", "unset", "coder", "TELEGRAM_BOT_TOKEN"], env);
    expect(unsetRes.exitCode).toBe(0);
  });

  it("rejects invalid ask grammar before connecting to the daemon", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-cli-ask-args-"));
    cleanups.push(async () => {
      rmSync(home, { recursive: true, force: true });
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANVA_HOME: home,
      ANVA_AGENT_SLUG: "session-agent",
    };
    delete env.ANVA_API;
    delete env.ANVA_TOKEN;
    delete env.ANVA_THREAD_ID;

    const invalidCases = [
      ["ask", "coder", "hello"],
      ["ask", "--thread", "th_1", "hello", "extra"],
      ["ask", "--agent", "coder", "--thread", "th_1", "hello"],
      ["ask", "--agent", "--thread", "hello"],
      ["ask", "--thread", "--agent", "hello"],
      ["ask", "--thread=", "hello"],
      ["ask", "--agent", " ", "hello"],
      ["ask", "hello", "--thread"],
      ["ask", "hello", "--wait", "--notify", "--parent", "th_parent"],
      ["ask", "hello", "--notify"],
      ["ask", "hello", "--unknown-option"],
    ];

    for (const argv of invalidCases) {
      const result = await runCli(argv, env);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("error: invalid_args");
    }

    const invalidSlugCases = [["ask", "--agent", "Team Bot", "hello"]];
    for (const argv of invalidSlugCases) {
      const result = await runCli(argv, env);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("error: agent_slug_invalid");
    }
  });

  it("continues an ask without sending the session agent", async () => {
    const requests: Array<{
      readonly method: string;
      readonly url: string;
      readonly body: unknown;
    }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      requests.push({
        method: request.method,
        url: request.url,
        body: await request.json(),
      });
      return Response.json({ async: true, threadId: "th_target", turnSeq: 2, accepted: true });
    });

    try {
      const env: NodeJS.ProcessEnv = {
        ANVA_API: "http://anva-test.invalid",
        ANVA_TOKEN: "test-only",
        ANVA_AGENT_SLUG: "session-agent",
        ANVA_THREAD_ID: "th_parent",
      };
      const result = await runCli(
        ["ask", "--thread=th_target", "--no-notify", "--", "--agent"],
        env,
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("Sent to thread th_target (turn #2)");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toEqual({
        method: "POST",
        url: "http://anva-test.invalid/v1/ask",
        body: {
          threadId: "th_target",
          parentThreadId: "th_parent",
          notifyParent: false,
          prompt: "--agent",
        },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("uses the session agent for a new ask without explicit agent", async () => {
    const requests: Array<{
      readonly method: string;
      readonly url: string;
      readonly body: unknown;
    }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      requests.push({
        method: request.method,
        url: request.url,
        body: await request.json(),
      });
      return Response.json({ async: true, threadId: "th_new", turnSeq: 1, accepted: true });
    });

    try {
      const env: NodeJS.ProcessEnv = {
        ANVA_API: "http://anva-test.invalid",
        ANVA_TOKEN: "test-only",
        ANVA_AGENT_SLUG: "session-agent",
      };
      const result = await runCli(["ask", "hello"], env);

      expect(result.exitCode).toBe(0);
      expect(requests).toEqual([
        {
          method: "POST",
          url: "http://anva-test.invalid/v1/ask",
          body: { agent: "session-agent", prompt: "hello" },
        },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("acknowledges queued continuations without reporting the active turn number", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-cli-queued-"));
    const held = Promise.withResolvers<void>();
    const app = createAnvaApp({ home, port: 0, harness: createMockHarness(held.promise) });
    await app.start();
    cleanups.push(async () => {
      held.resolve();
      await held.promise;
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    const env = { ANVA_HOME: home };
    const createRes = await runCli(
      ["agent", "create", "coder", "--name", "Coder", "--harness", "mock"],
      env,
    );
    expect(createRes.exitCode, createRes.stderr).toBe(0);
    const first = await runCli(["ask", "--agent", "coder", "first", "--json"], env);
    expect(first.exitCode, first.stderr).toBe(0);
    const { threadId } = JSON.parse(first.stdout) as { readonly threadId: string };

    const queued = await runCli(["ask", "--thread", threadId, "second", "--json"], env);
    expect(queued.exitCode, queued.stderr).toBe(0);
    expect(JSON.parse(queued.stdout)).toEqual({
      async: true,
      accepted: true,
      threadId,
      queued: true,
    });

    const text = await runCli(["ask", "--thread", threadId, "third"], env);
    expect(text.exitCode, text.stderr).toBe(0);
    expect(text.stdout).toBe(`Queued prompt for thread ${threadId}`);
  });

  it("runs agent create, multi-turn ask, and thread list/status/search/read", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-cli-e2e-"));
    const app = createAnvaApp({
      home,
      port: 0,
      harness: createMockHarness(),
    });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    const env = { ANVA_HOME: home };

    const createRes = await runCli(
      ["agent", "create", "coder", "--name", "Coder", "--harness", "mock", "--json"],
      env,
    );
    expect(createRes.exitCode, createRes.stderr).toBe(0);

    const ask1 = await runCli(
      ["ask", "--agent", "coder", "记忆中的部署方案是什么", "--wait", "--json"],
      env,
    );
    expect(ask1.exitCode).toBe(0);
    const parsed1 = JSON.parse(ask1.stdout) as {
      readonly threadId: string;
      readonly reply: string;
    };
    expect(parsed1.reply).toBe("reply:记忆中的部署方案是什么");

    const ask2 = await runCli(
      ["ask", "--thread", parsed1.threadId, "补充说明", "--wait", "--json"],
      env,
    );
    expect(ask2.exitCode).toBe(0);
    expect((JSON.parse(ask2.stdout) as { readonly threadId: string }).threadId).toBe(
      parsed1.threadId,
    );

    const removedSessionRes = await runCli(["session", "search", "部署方案"], env);
    expect(removedSessionRes.exitCode).toBe(1);
    expect(removedSessionRes.stderr).toContain("unknown_command");

    const searchRes = await runCli(
      ["thread", "search", "部署方案", "--agent", "coder", "--json"],
      env,
    );
    expect(searchRes.exitCode).toBe(0);
    const searchData = JSON.parse(searchRes.stdout) as {
      readonly hits: { readonly threadId: string }[];
    };
    expect(searchData.hits[0]?.threadId).toBe(parsed1.threadId);

    // Inside an agent session (ANVA_THREAD_ID set), thread search automatically excludes the current thread unless --thread is passed
    const excludedSearchRes = await runCli(
      ["thread", "search", "部署方案", "--agent", "coder", "--json"],
      { ...env, ANVA_THREAD_ID: parsed1.threadId },
    );
    expect(excludedSearchRes.exitCode).toBe(0);
    expect(
      (JSON.parse(excludedSearchRes.stdout) as { readonly hits: unknown[] }).hits,
    ).toHaveLength(0);

    const explicitThreadSearchRes = await runCli(
      ["thread", "search", "部署方案", "--agent", "coder", "--thread", parsed1.threadId, "--json"],
      { ...env, ANVA_THREAD_ID: parsed1.threadId },
    );
    expect(explicitThreadSearchRes.exitCode).toBe(0);
    expect(
      (JSON.parse(explicitThreadSearchRes.stdout) as { readonly hits: { threadId: string }[] })
        .hits[0]?.threadId,
    ).toBe(parsed1.threadId);

    // thread read works without --agent
    const readRes = await runCli(["thread", "read", parsed1.threadId, "--json"], env);
    expect(readRes.exitCode).toBe(0);
    const readData = JSON.parse(readRes.stdout) as ThreadReadResult;
    expect(readData.agentSlug).toBe("coder");
    expect(readData.messages).toHaveLength(4);

    const read = (...args: string[]) => runCli(["thread", "read", parsed1.threadId, ...args], env);
    const around = await read("--around", readData.messages[1]!.id, "--context", "1", "--json");
    expect(around.exitCode, around.stderr).toBe(0);
    expect(JSON.parse(around.stdout)).toEqual({
      ...readData,
      messages: readData.messages.slice(0, 3),
    });
    const tail = await read("--tail", "1", "--full", "--json");
    expect(JSON.parse(tail.stdout)).toEqual({ ...readData, messages: readData.messages.slice(-1) });

    const other = app.store.createThread({ agentSlug: "coder", harness: "mock" });
    const missing = await runCli(
      ["thread", "read", other.id, "--around", readData.messages[0]!.id],
      env,
    );
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain(
      `Message "${readData.messages[0]!.id}" was not found in thread "${other.id}"`,
    );
    const conflict = await read("--around", readData.messages[0]!.id, "--tail", "2");
    expect(conflict.exitCode).not.toBe(0);
    expect(conflict.stderr).toContain("--around and --tail");
    const invalid = await read("--around", readData.messages[0]!.id, "--context", "-1");
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.stderr).toContain("--context must be");

    // thread status reflects persisted state and latest reply
    const statusRes = await runCli(["thread", "status", parsed1.threadId, "--json"], env);
    expect(statusRes.exitCode).toBe(0);
    const statusData = JSON.parse(statusRes.stdout) as {
      readonly thread: { readonly status: string; readonly turnSeq: number };
      readonly lastReply: { readonly content: string } | null;
    };
    expect(statusData.thread.status).toBe("completed");
    expect(statusData.thread.turnSeq).toBe(2);
    expect(statusData.lastReply?.content).toBe("reply:补充说明");

    const childAsk = await runCli(["ask", "--agent", "coder", "后台子任务"], {
      ...env,
      ANVA_THREAD_ID: parsed1.threadId,
    });
    expect(childAsk.exitCode).toBe(0);

    const childrenList = await runCli(["thread", "list", "--children", "--json"], {
      ...env,
      ANVA_THREAD_ID: parsed1.threadId,
    });
    expect(childrenList.exitCode).toBe(0);
    const childrenData = JSON.parse(childrenList.stdout) as {
      readonly threads: { readonly id: string; readonly parentThreadId: string | null }[];
    };
    expect(childrenData.threads).toHaveLength(1);
    expect(childrenData.threads[0]?.parentThreadId).toBe(parsed1.threadId);
    expect(childAsk.stdout).toBe(
      `Started thread ${childrenData.threads[0]?.id} (turn #1, will notify parent)`,
    );
  });

  it("connects, lists, sends text/file, and disconnects a telegram channel via CLI", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-cli-chan-"));
    const sentPayloads: Array<{ readonly method: string; readonly chatId?: string }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        await new Promise<void>((resolve) => {
          init?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      if (method === "getMe") {
        return Response.json({
          ok: true,
          result: { id: 88, is_bot: true, first_name: "CliBot", username: "anva_cli_bot" },
        });
      }
      if (method === "setMyCommands") {
        return Response.json({ ok: true, result: true });
      }
      if (method === "sendRichMessage" || method === "sendDocument") {
        let chatId = "";
        if (typeof init?.body === "string") {
          chatId = String((JSON.parse(init.body) as { chat_id?: string }).chat_id ?? "");
        } else if (init?.body instanceof FormData) {
          const val = init.body.get("chat_id");
          chatId = typeof val === "string" ? val : "";
        }
        sentPayloads.push({ method, chatId });
        return Response.json({
          ok: true,
          result: { message_id: 501, chat: { id: 999, type: "private" }, date: 1 },
        });
      }
      return Response.json({ ok: false, description: `Unexpected ${method}` }, { status: 400 });
    }) as typeof fetch;

    const app = createAnvaApp({
      home,
      port: 0,
      harness: createMockHarness(),
      channels: (ctx) => createChannelRouter(ctx, { fetchImpl, pollTimeoutSec: 1 }),
    });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    const env = { ANVA_HOME: home };
    const createRes = await runCli(
      ["agent", "create", "coder", "--name", "Coder", "--harness", "mock"],
      env,
    );
    expect(createRes.exitCode, createRes.stderr).toBe(0);

    const connectRes = await runCli(
      ["channel", "connect", "telegram", "--agent", "coder", "--token", "123:abc", "--json"],
      env,
    );
    expect(connectRes.exitCode).toBe(0);
    const connData = JSON.parse(connectRes.stdout) as {
      readonly connection: {
        readonly id: string;
        readonly botName: string;
        readonly pairingUrl?: string;
      };
    };
    expect(connData.connection.botName).toBe("@anva_cli_bot");
    expect(connData.connection.pairingUrl).toMatch(
      /^https:\/\/t\.me\/anva_cli_bot\?start=[A-Za-z0-9_-]+$/,
    );

    const listRes = await runCli(["channel", "list", "--json"], env);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain(connData.connection.id);

    const sendRes = await runCli(["channel", "send", "999", "hello world", "--json"], env);
    expect(sendRes.exitCode).toBe(0);

    const notePath = join(home, "note.txt");
    writeFileSync(notePath, "report content", "utf8");
    const fileRes = await runCli(
      ["channel", "send", "999:7", "attached", "--file", notePath, "--json"],
      env,
    );
    expect(fileRes.exitCode).toBe(0);

    // Implicit ANVA_THREAD_ID target when <target> is omitted
    const routedThread = app.store.createThread({
      agentSlug: "coder",
      title: "tg",
      source: "channel",
      harness: "mock",
    });
    app.store.upsertChannelRoute({
      connectionId: connData.connection.id,
      externalChatId: "999",
      externalThreadId: "7",
      threadId: routedThread.id,
    });
    const implicitRes = await runCli(
      ["channel", "send", "--file", notePath, "implicit caption", "--json"],
      { ...env, ANVA_THREAD_ID: routedThread.id },
    );
    expect(implicitRes.exitCode).toBe(0);

    const negTargetRes = await runCli(
      ["channel", "send", "-100123", "negative chat id", "--json"],
      env,
    );
    expect(negTargetRes.exitCode).toBe(0);
    expect(sentPayloads).toEqual([
      { method: "sendRichMessage", chatId: "999" },
      { method: "sendDocument", chatId: "999" },
      { method: "sendDocument", chatId: "999" },
      { method: "sendRichMessage", chatId: "-100123" },
    ]);

    const renameRes = await runCli(
      ["thread", "rename", routedThread.id, "Renamed Topic", "--json"],
      env,
    );
    expect(renameRes.exitCode).toBe(0);
    expect(
      (JSON.parse(renameRes.stdout) as { readonly thread: { readonly title: string } }).thread
        .title,
    ).toBe("Renamed Topic");

    const disconnectRes = await runCli(
      ["channel", "disconnect", connData.connection.id, "--json"],
      env,
    );
    expect(disconnectRes.exitCode).toBe(0);
  });

  it("supports automation enable/disable, rejects stray update args, and supports preflight-only test", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-cli-auto-"));
    const app = createAnvaApp({
      home,
      port: 0,
      harness: createMockHarness(),
    });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    const env = { ANVA_HOME: home };
    const agentRes = await runCli(
      ["agent", "create", "ops", "--name", "Ops", "--harness", "mock"],
      env,
    );
    expect(agentRes.exitCode, agentRes.stderr).toBe(0);

    // Help documents preflight JSON contract
    const createHelp = await runCli(["automation", "create", "--help"], env);
    expect(createHelp.exitCode).toBe(0);
    expect(createHelp.stdout).toContain("runAgent");

    // Create with --script and --prompt shows preflight-only tip
    const created = await runCli(
      [
        "automation",
        "create",
        "--agent",
        "ops",
        "--name",
        "Check",
        "--cron",
        "0 9 * * *",
        "--script",
        `echo '{"runAgent": true, "context": "hi"}'`,
        "--prompt",
        "Run check",
      ],
      env,
    );
    expect(created.exitCode, created.stderr).toBe(0);
    expect(created.stdout).toContain("enabled");
    expect(created.stdout).toContain("--preflight-only");

    const idMatch = /\((au_[a-z0-9]+)/.exec(created.stdout);
    expect(idMatch?.[1]).toBeTruthy();
    const autoId = idMatch![1]!;

    // Stray positional argument like `--enabled false` is rejected instead of silently keeping enabled
    const strayUpdate = await runCli(["automation", "update", autoId, "--enabled", "false"], env);
    expect(strayUpdate.exitCode).toBe(1);
    expect(strayUpdate.stderr).toContain("error: invalid_args");
    expect(strayUpdate.stderr).toContain("disable");

    // Conflicting --enabled and --disabled is rejected
    const conflictUpdate = await runCli(
      ["automation", "update", autoId, "--enabled", "--disabled"],
      env,
    );
    expect(conflictUpdate.exitCode).toBe(1);
    expect(conflictUpdate.stderr).toContain("error: invalid_args");

    // Kebab-case flag --timeout-ms works and update echoes updated state
    const validUpdate = await runCli(["automation", "update", autoId, "--timeout-ms", "5000"], env);
    expect(validUpdate.exitCode, validUpdate.stderr).toBe(0);
    expect(validUpdate.stdout).toContain("enabled");

    // Dedicated disable / enable subcommands
    const disableRes = await runCli(["automation", "disable", autoId], env);
    expect(disableRes.exitCode, disableRes.stderr).toBe(0);
    expect(disableRes.stdout).toContain("disabled");
    expect(app.store.getAutomation(autoId)?.enabled).toBe(false);

    const enableRes = await runCli(["automation", "enable", autoId], env);
    expect(enableRes.exitCode, enableRes.stderr).toBe(0);
    expect(enableRes.stdout).toContain("enabled");
    expect(app.store.getAutomation(autoId)?.enabled).toBe(true);

    // Preflight-only test validates script without invoking agent
    const preflightRes = await runCli(["automation", "test", autoId, "--preflight-only"], env);
    expect(preflightRes.exitCode, preflightRes.stderr).toBe(0);
    expect(preflightRes.stdout).toContain("preflight-only");
    expect(preflightRes.stdout).toContain("status=succeeded");
    expect(preflightRes.stdout).not.toContain("thread=");

    // `anva harnesses` displays remaining quota explicitly as "% left"
    const harnessesRes = await runCli(["harnesses"], env);
    expect(harnessesRes.exitCode, harnessesRes.stderr).toBe(0);
    expect(harnessesRes.stdout).toContain("Gemini Models · Weekly Limit: 70% left");
  });

  it("supports ask --effort and displays effort in thread status and list", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-cli-effort-"));
    const app = createAnvaApp({
      home,
      port: 0,
      harness: createMockHarness(),
    });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    const env = { ANVA_HOME: home };
    const created = await runCli(
      ["agent", "create", "analyst", "--name", "Analyst", "--harness", "mock"],
      env,
    );
    expect(created.exitCode, created.stderr).toBe(0);

    const askRes = await runCli(
      ["ask", "--agent", "analyst", "Hello", "--effort", "xhigh", "--wait", "--json"],
      env,
    );
    expect(askRes.exitCode, askRes.stderr).toBe(0);
    const { threadId } = JSON.parse(askRes.stdout) as { readonly threadId: string };
    expect(app.store.getThread(threadId)?.effort).toBe("xhigh");

    // Switch effort via ask --thread --effort
    const switchRes = await runCli(
      ["ask", "--thread", threadId, "Follow up", "--effort", "low", "--wait"],
      env,
    );
    expect(switchRes.exitCode, switchRes.stderr).toBe(0);
    expect(app.store.getThread(threadId)?.effort).toBe("low");

    const statusRes = await runCli(["thread", "status", threadId], env);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain("Effort: low");

    const listThreadsRes = await runCli(["thread", "list", "--agent", "analyst"], env);
    expect(listThreadsRes.exitCode).toBe(0);
    expect(listThreadsRes.stdout).toContain("mock@low");

    // Reset effort via ask --thread --effort default (applies model default "medium" on resumed session)
    const resetRes = await runCli(
      ["ask", "--thread", threadId, "Back to default", "--effort", "default", "--wait"],
      env,
    );
    expect(resetRes.exitCode, resetRes.stderr).toBe(0);
    expect(app.store.getThread(threadId)?.effort).toBe("medium");
  });
});
