import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRuntimeRegistry, type Runtime, UnsupportedOptionError } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { type AnvaApp, createAnvaApp, writeRestartNotice } from "./app.ts";
import type { ChannelBridge, ChannelSendInput } from "./channels/types.ts";
import { createStderrLogger } from "./logger.ts";
import { resolveAnvaPaths } from "./paths.ts";
import { ThreadManager } from "./runtime/thread-manager.ts";
import { AnvaStore } from "./store/db.ts";
import {
  createOarHarnessAdapter,
  type HarnessAdapter,
  type HarnessCompactResult,
  type HarnessOpenOptions,
  type HarnessSessionCallbacks,
  type HarnessSessionHandle,
} from "./harness/oar-adapter.ts";
import { setAgentEnvVar } from "./home/env.ts";
import { MIGRATIONS, SCHEMA_MIGRATIONS_SQL } from "./store/schema.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function setupApp(
  options: {
    readonly failResumeOn?: Set<string>;
    readonly onTurn?: Parameters<typeof scriptedRuntime>[0]["turn"];
    readonly openedEfforts?: Array<string | undefined>;
    readonly rejectEfforts?: Set<string>;
  } = {},
): { readonly app: AnvaApp; readonly home: string } {
  const home = mkdtempSync(join(tmpdir(), "anva-app-test-"));
  const nativeSessionEfforts = new Map<string, string | null>();

  const baseAlpha = scriptedRuntime({
    id: "alpha",
    brand: { name: "Alpha", icon: null },
    turn:
      options.onTurn ??
      (async (turn) => {
        if (turn.input === "slow") {
          await new Promise((r) => setTimeout(r, 80));
          turn.say(`done:${turn.steered.join("+")}`);
          return;
        }
        const envVal = turn.options.env?.MY_API_KEY ?? "none";
        turn.say(`echo:${turn.input}|env=${envVal}|model=${turn.options.model ?? "default"}`);
      }),
  });

  const alpha: Runtime = {
    ...baseAlpha,
    listModels: async () => ({
      kind: "ok",
      models: [
        {
          id: "alpha-1",
          displayName: "Alpha 1",
          default: true,
          effortLevels: ["low", "medium", "high", "xhigh"],
          defaultEffort: "medium",
        },
        {
          id: "alpha-2",
          displayName: "Alpha 2",
          effortLevels: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
        { id: "alpha-3", displayName: "Alpha 3" },
        {
          id: "alpha-4",
          displayName: "Alpha 4",
          effortUnavailableReason: "Native catalog could not probe effort menu right now.",
        },
      ],
    }),
    session: async (installation, sessionOptions, context) => {
      if (sessionOptions.effort && options.rejectEfforts?.has(sessionOptions.effort)) {
        throw new UnsupportedOptionError(
          "effort",
          `alpha refused effort "${sessionOptions.effort}" on this account`,
        );
      }
      if (sessionOptions.resume && options.failResumeOn?.has(sessionOptions.resume)) {
        throw new Error(`missing session ${sessionOptions.resume}`);
      }
      const { effort, ...baseOptions } = sessionOptions;
      const session = await baseAlpha.session(installation, baseOptions, context);
      // Mirror real OAR resume semantics: omitted effort preserves the native session's prior level.
      const effectiveEffort =
        effort !== undefined
          ? effort
          : sessionOptions.resume
            ? (nativeSessionEfforts.get(sessionOptions.resume) ?? null)
            : null;
      nativeSessionEfforts.set(session.id, effectiveEffort);
      options.openedEfforts?.push(effectiveEffort ?? undefined);
      return {
        ...session,
        effort: () => ({ value: effectiveEffort, seq: 0 }),
      };
    },
  };

  const beta = scriptedRuntime({
    id: "beta",
    brand: { name: "Beta", icon: null },
    turn: (turn) => {
      turn.say(`beta:${turn.input}`);
    },
  });

  const registry = createRuntimeRegistry([alpha, beta]);
  const app = createAnvaApp({
    home,
    port: 0,
    harness: createOarHarnessAdapter(registry),
    idleTtlMs: 60_000,
  });

  cleanups.push(async () => {
    await app.stop();
    rmSync(home, { recursive: true, force: true });
  });

  return { app, home };
}

async function api<T>(
  app: AnvaApp,
  method: string,
  path: string,
  body?: unknown,
  token = app.token,
): Promise<{ readonly status: number; readonly data: T }> {
  const res = await fetch(`${app.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

describe("AnvaApp + Local IPC API + OAR scriptedRuntime", () => {
  it("returns only the final text segment and preserves progress in thread history", async () => {
    const { app } = setupApp({
      onTurn: async (turn) => {
        turn.say("Checking files. ");
        await turn.tool("read", "{}");
        turn.say("Checking results. ");
        await turn.tool("bash", "{}");
        turn.say("All ");
        turn.say("checks passed.");
      },
    });
    await app.start();
    await api(app, "POST", "/v1/agents", { slug: "coder", name: "Coder", harness: "alpha" });

    const result = await api<{
      readonly threadId: string;
      readonly messageId: string;
      readonly reply: string;
    }>(app, "POST", "/v1/ask", { agent: "coder", prompt: "Run checks", wait: true });
    expect(result.status).toBe(200);
    expect(result.data.reply).toBe("All checks passed.");

    const history = await api<{
      readonly messages: readonly {
        readonly id: string;
        readonly role: string;
        readonly content: string;
      }[];
    }>(app, "GET", `/v1/threads/${result.data.threadId}/read`);
    expect(history.status).toBe(200);
    expect(history.data.messages).toContainEqual(
      expect.objectContaining({
        id: result.data.messageId,
        role: "assistant",
        content: "Checking files. Checking results. All checks passed.",
      }),
    );
  });

  it("enforces Bearer auth, injects per-agent .env, and supports multi-turn & concurrent threads", async () => {
    const { app } = setupApp();
    await app.start();

    const unauth = await fetch(`${app.url}/v1/agents`);
    expect(unauth.status).toBe(401);

    const created = await api<{ readonly agent: { readonly slug: string } }>(
      app,
      "POST",
      "/v1/agents",
      { slug: "coder", name: "Coder", harness: "alpha" },
    );
    expect(created.status).toBe(201);

    setAgentEnvVar(app.paths.agentEnv("coder"), "MY_API_KEY", "secret-xyz-999");

    // Turn 1: creates new thread & receives .env variable
    const turn1 = await api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { agent: "coder", prompt: "hello", wait: true },
    );
    expect(turn1.status).toBe(200);
    expect(turn1.data.reply).toBe("echo:hello|env=secret-xyz-999|model=default");

    // Turn 2: multi-turn on same thread
    const turn2 = await api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { threadId: turn1.data.threadId, prompt: "follow-up", wait: true },
    );
    expect(turn2.status).toBe(200);
    expect(turn2.data.threadId).toBe(turn1.data.threadId);
    expect(turn2.data.reply).toContain("echo:follow-up");

    // Concurrent second thread on the same agent
    const [rA, rB] = await Promise.all([
      api<{ readonly threadId: string; readonly reply: string }>(app, "POST", "/v1/ask", {
        agent: "coder",
        prompt: "parallel-1",
        wait: true,
      }),
      api<{ readonly threadId: string; readonly reply: string }>(app, "POST", "/v1/ask", {
        agent: "coder",
        prompt: "parallel-2",
        wait: true,
      }),
    ]);
    expect(rA.data.threadId).not.toBe(rB.data.threadId);
    expect(rA.data.reply).toContain("parallel-1");
    expect(rB.data.reply).toContain("parallel-2");
  });

  it("steers into an active turn", async () => {
    const { app } = setupApp();
    await app.start();
    await api(app, "POST", "/v1/agents", { slug: "coder", name: "Coder", harness: "alpha" });

    const firstPromise = api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { agent: "coder", prompt: "slow", wait: true },
    );

    // Wait briefly until thread is persisted and active turn is running
    let threadId = "";
    for (let i = 0; i < 40; i += 1) {
      const list = await api<{ readonly threads: { readonly id: string }[] }>(
        app,
        "GET",
        "/v1/threads?agent=coder",
      );
      const first = list.data.threads[0];
      if (first) {
        threadId = first.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(threadId).toMatch(/^th_/);

    const steeredPromise = api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId,
      prompt: "extra-hint",
      wait: true,
    });

    const [firstRes, steeredRes] = await Promise.all([firstPromise, steeredPromise]);
    expect(firstRes.data.reply).toBe("done:extra-hint");
    expect(steeredRes.data.reply).toBe("done:extra-hint");
  });

  it("queues automation after a busy turn and prompts directly when idle", async () => {
    const userTurn = Promise.withResolvers<void>();
    const automationTurn = Promise.withResolvers<void>();
    const { app } = setupApp({
      onTurn: async (turn) => {
        if (turn.input === "user-task") {
          await userTurn.promise;
          turn.say(`user-reply:${turn.steered.join("+")}`);
        } else {
          await automationTurn.promise;
          turn.say(`automation-reply:${turn.input}`);
        }
      },
    });
    await app.start();
    await api(app, "POST", "/v1/agents", { slug: "coder", name: "Coder", harness: "alpha" });

    const first = await api<{ readonly threadId: string; readonly turnSeq: number }>(
      app,
      "POST",
      "/v1/ask",
      { agent: "coder", prompt: "user-task" },
    );
    expect(first.status).toBe(200);
    const { threadId, turnSeq } = first.data;
    const automation = app.automations.create({
      agentSlug: "coder",
      name: "Background check",
      triggerType: "cron",
      cronExpr: "0 9 * * *",
      enabled: false,
      targetThreadId: threadId,
      prompt: "scheduled-task",
    });

    const replies = () =>
      app.store
        .listMessages(threadId)
        .filter((msg) => msg.role === "assistant")
        .map((msg) => msg.content);
    const busyRun = app.automations.test(automation.id);
    try {
      // This input is delivered after the automation while the first turn is still held open.
      const followUp = await api<{ readonly turnSeq: number }>(app, "POST", "/v1/ask", {
        threadId,
        prompt: "user-hint",
      });
      expect(followUp.status).toBe(200);
      expect(followUp.data.turnSeq).toBe(turnSeq);

      userTurn.resolve();
      await waitUntil(() => replies().length === 1);
      expect(replies()).toEqual(["user-reply:user-hint"]);
      expect(app.store.getThread(threadId)?.turnSeq).toBe(turnSeq + 1);
      expect(app.automations.runs(automation.id)[0]?.status).toBe("running_agent");
    } finally {
      userTurn.resolve();
      automationTurn.resolve();
    }
    expect(await busyRun).toMatchObject({ status: "succeeded", threadId });
    expect(replies()).toEqual(["user-reply:user-hint", "automation-reply:scheduled-task"]);

    expect(await app.automations.test(automation.id)).toMatchObject({
      status: "succeeded",
      threadId,
    });
    expect(app.store.getThread(threadId)?.turnSeq).toBe(turnSeq + 2);
    expect(replies().at(-1)).toBe("automation-reply:scheduled-task");
  });

  it("enforces immutable thread harness, validates /model against current harness, and fails fast on resume error", async () => {
    const failResumeOn = new Set<string>();
    const { app } = setupApp({ failResumeOn });
    await app.start();

    await api(app, "POST", "/v1/agents", { slug: "coder", name: "Coder", harness: "alpha" });

    const tAlpha = await api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { agent: "coder", prompt: "initial", wait: true },
    );
    expect(tAlpha.status).toBe(200);

    // Changing agent default harness only affects new threads
    await api(app, "PATCH", "/v1/agents/coder", { harness: "beta" });
    const tBeta = await api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { agent: "coder", prompt: "new-default", wait: true },
    );
    expect(tBeta.data.reply).toBe("beta:new-default");

    // Existing thread stays pinned to alpha and rejects cross-harness ask
    const crossHarness = await api<{ readonly error: string }>(app, "POST", "/v1/ask", {
      threadId: tAlpha.data.threadId,
      harness: "beta",
      prompt: "switch",
    });
    expect(crossHarness.status).toBe(400);
    expect(crossHarness.data.error).toBe("harness_immutable");

    // Switching model within current harness validates against listModels
    const badModel = await api<{ readonly error: string }>(
      app,
      "PATCH",
      `/v1/threads/${tAlpha.data.threadId}/model`,
      { model: "nonexistent-model" },
    );
    expect(badModel.status).toBe(400);
    expect(badModel.data.error).toBe("model_not_supported");

    const goodModel = await api<{ readonly thread: { readonly model: string } }>(
      app,
      "PATCH",
      `/v1/threads/${tAlpha.data.threadId}/model`,
      { model: "alpha-2" },
    );
    expect(goodModel.status).toBe(200);
    expect(goodModel.data.thread.model).toBe("alpha-2");

    // Resumes with new model on the same native_session_id
    const resumed = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: tAlpha.data.threadId,
      prompt: "after-model-switch",
      wait: true,
    });
    expect(resumed.status).toBe(200);
    expect(resumed.data.reply).toContain("model=alpha-2");

    // Simulate lost native session + idle eviction -> resume MUST fail fast, never silently create a new session
    const storedThread = app.store.getThread(tAlpha.data.threadId)!;
    expect(storedThread.nativeSessionId).toBeTruthy();
    failResumeOn.add(storedThread.nativeSessionId!);
    await app.threads.switchModel(tAlpha.data.threadId, "alpha-1"); // disposes active handle cleanly

    const failedResume = await api<{ readonly error: string }>(app, "POST", "/v1/ask", {
      threadId: tAlpha.data.threadId,
      prompt: "should-fail",
    });
    expect(failedResume.status).toBe(409);
    expect(failedResume.data.error).toBe("session_resume_failed");
  });

  it("delivers persona, memory, and manual inline on Turn 1 when harness refuses appendSystemPrompt", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-noprompt-test-"));
    const seenInputs: string[] = [];
    const baseNoPrompt = scriptedRuntime({
      id: "noprompt",
      brand: { name: "NoPrompt", icon: null },
      turn: (turn) => {
        seenInputs.push(turn.input);
        turn.say(`ack:${seenInputs.length}`);
      },
    });
    const noPromptRuntime: Runtime = {
      ...baseNoPrompt,
      refusedSessionOptions: { appendSystemPrompt: "unsupported" },
    };
    const app = createAnvaApp({
      home,
      port: 0,
      harness: createOarHarnessAdapter(createRuntimeRegistry([noPromptRuntime])),
    });

    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await app.start();
    await api(app, "POST", "/v1/agents", {
      slug: "coder",
      name: "Coder",
      harness: "noprompt",
      persona: "You are a strict Rust reviewer.",
    });

    const t1 = await api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { agent: "coder", prompt: "first question", wait: true },
    );
    expect(t1.status).toBe(200);
    expect(t1.data.reply).toBe("ack:1");

    const t2 = await api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { threadId: t1.data.threadId, prompt: "second question", wait: true },
    );
    expect(t2.status).toBe(200);
    expect(t2.data.reply).toBe("ack:2");

    expect(seenInputs).toHaveLength(2);
    expect(seenInputs[0]).toContain("<system_context>");
    expect(seenInputs[0]).toContain("You are a strict Rust reviewer.");
    expect(seenInputs[0]).toContain("<memory_snapshot>");
    expect(seenInputs[0]).toContain("<anva_runtime>");
    expect(seenInputs[0]).toContain("service restart [--delay <seconds>]");
    expect(seenInputs[0]).toContain("</system_context>\n\nfirst question");

    expect(seenInputs[1]).toBe("second question");

    const stored = app.store.listMessages(t1.data.threadId, 10);
    expect(stored.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "first question",
      "second question",
    ]);
  });
});

interface ControlledTurn {
  readonly prompt: string;
  readonly callbacks: HarnessSessionCallbacks;
  emitDelta(text: string): void;
  emitTool(name: string): void;
  complete(reply?: string): void;
  fail(reason: string): void;
  exit(reason?: string): void;
}

function createControlledHarness() {
  let seq = 0;
  const turns: ControlledTurn[] = [];
  const deliveredPrompts: Array<{ readonly sessionId: string; readonly text: string }> = [];

  const harness: HarnessAdapter = {
    has: (id) => id === "ctrl" || id === "alt",
    refusesEnv: () => false,
    catalog: () => Promise.resolve([]),
    probe: (id) =>
      Promise.resolve({
        id,
        name: id,
        installed: true,
        noEnv: false,
        auth: { kind: "signed_in" },
      }),
    models: () => Promise.resolve({ kind: "ok", models: [] }),
    open: (options: HarnessOpenOptions, callbacks: HarnessSessionCallbacks) => {
      seq += 1;
      const sessionId = options.resume ?? `ctrl-sess-${seq}`;
      let running = false;
      const handle: HarnessSessionHandle = {
        id: sessionId,
        supportsImages: true,
        deliver: (text: string) => {
          deliveredPrompts.push({ sessionId, text });
          if (running) {
            return Promise.resolve("steered");
          }
          running = true;
          const ctrl: ControlledTurn = {
            prompt: text,
            callbacks,
            emitDelta: (chunk) => callbacks.onTextDelta(chunk),
            emitTool: (name) => callbacks.onToolCallStarted?.(name),
            complete: (reply) => {
              running = false;
              if (reply) {
                callbacks.onTextDelta(reply);
              }
              callbacks.onTurnEnded({ kind: "completed" });
            },
            fail: (reason) => {
              running = false;
              callbacks.onTurnEnded({ kind: "failed", failure: "unknown", reason });
            },
            exit: (reason) => {
              running = false;
              callbacks.onExited(reason);
            },
          };
          turns.push(ctrl);
          return Promise.resolve("prompted");
        },
        abort: () => {
          running = false;
          callbacks.onTurnEnded({ kind: "aborted" });
          return Promise.resolve();
        },
        dispose: () => Promise.resolve(),
        contextUsage: () => null,
        activeModel: () => options.model ?? null,
        isRunning: () => running,
      };
      return Promise.resolve(handle);
    },
  };

  return { harness, turns, deliveredPrompts };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Thread status and parent-child delegation", () => {
  it("persists turn status, exposes live progress in status endpoint, and removes /v1/sessions/*", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-thread-status-"));
    const { harness, turns } = createControlledHarness();
    const app = createAnvaApp({ home, port: 0, harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await app.start();
    await api(app, "POST", "/v1/agents", { slug: "main", name: "Main", harness: "ctrl" });

    // Removed session endpoints return 404
    const oldSessionSearch = await fetch(`${app.url}/v1/sessions/search?agent=main&q=hi`, {
      headers: { authorization: `Bearer ${app.token}` },
    });
    expect(oldSessionSearch.status).toBe(404);

    // Start async turn and inspect live progress
    const started = await api<{
      readonly async: true;
      readonly threadId: string;
      readonly turnSeq: number;
    }>(app, "POST", "/v1/ask", { agent: "main", prompt: "  long job\r\njob details  " });
    expect(started.status).toBe(200);
    expect(started.data.async).toBe(true);
    expect(started.data.turnSeq).toBe(1);

    await waitUntil(() => turns.length === 1);
    turns[0]!.emitTool("bash");
    turns[0]!.emitDelta("working on step 1");

    const liveStatus = await api<{
      readonly thread: {
        readonly status: string;
        readonly turnSeq: number;
        readonly title: string;
      };
      readonly runtime: {
        readonly running: boolean;
        readonly currentTool: string | null;
        readonly recentTools: readonly string[];
        readonly outputChars: number;
        readonly outputPreview: string | null;
      };
    }>(app, "GET", `/v1/threads/${started.data.threadId}/status`);
    expect(liveStatus.status).toBe(200);
    expect(liveStatus.data.thread.title).toBe("long job");
    expect(liveStatus.data.thread.status).toBe("running");
    expect(liveStatus.data.runtime.running).toBe(true);
    expect(liveStatus.data.runtime.recentTools).toEqual(["bash"]);
    expect(liveStatus.data.runtime.outputPreview).toBe("working on step 1");

    // Complete -> persisted status=completed
    turns[0]!.complete(" finished");
    await waitUntil(() => app.store.getThread(started.data.threadId)?.status === "completed");

    // Fail-fast checks on ask
    const badNotifySync = await api<{ readonly error: string }>(app, "POST", "/v1/ask", {
      agent: "main",
      prompt: "hi",
      parentThreadId: started.data.threadId,
      wait: true,
      notifyParent: true,
    });
    expect(badNotifySync.status).toBe(400);
    const missingParent = await api<{ readonly error: string }>(app, "POST", "/v1/ask", {
      agent: "main",
      prompt: "hi",
      notifyParent: true,
    });
    expect(missingParent.status).toBe(400);
    const selfParent = await api<{ readonly error: string }>(app, "POST", "/v1/ask", {
      threadId: started.data.threadId,
      parentThreadId: started.data.threadId,
      notifyParent: true,
      prompt: "self",
    });
    expect(selfParent.status).toBe(400);

    // Failed turn persists failed + lastError; exited turn persists interrupted
    await api(app, "POST", "/v1/ask", {
      threadId: started.data.threadId,
      prompt: "fail me",
    });
    await waitUntil(() => turns.length === 2);
    turns[1]!.fail("quota exceeded");
    await waitUntil(() => app.store.getThread(started.data.threadId)?.status === "failed");
    expect(app.store.getThread(started.data.threadId)?.lastError).toBe("quota exceeded");

    await api(app, "POST", "/v1/ask", {
      threadId: started.data.threadId,
      prompt: "crash me",
    });
    await waitUntil(() => turns.length === 3);
    turns[2]!.exit("SIGKILL");
    await waitUntil(() => app.store.getThread(started.data.threadId)?.status === "interrupted");
    expect(app.store.getThread(started.data.threadId)?.lastError).toContain("SIGKILL");

    // Stale running thread recovery on startup
    const stale = app.store.createThread({ agentSlug: "main", harness: "ctrl", title: "stale" });
    app.store.markThreadTurnStarted(stale.id);
    expect(app.threads.recoverStaleThreads()).toBe(1);
    expect(app.store.getThread(stale.id)?.status).toBe("interrupted");
  });

  it("includes full child turn output in parent completion evidence", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-child-evidence-test-"));
    const { harness, turns } = createControlledHarness();
    const app = createAnvaApp({ home, port: 0, harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await app.start();
    await api(app, "POST", "/v1/agents", { slug: "main", name: "Main", harness: "ctrl" });
    await api(app, "POST", "/v1/agents", { slug: "coder", name: "Coder", harness: "alt" });

    const parentAsk = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "main",
      prompt: "parent turn",
    });
    const parentId = parentAsk.data.threadId;
    await waitUntil(() => turns.length === 1);
    turns[0]!.complete("parent ready");
    await waitUntil(() => app.store.getThread(parentId)?.status === "completed");

    await api(app, "POST", "/v1/ask", {
      agent: "coder",
      parentThreadId: parentId,
      prompt: "inspect child evidence",
    });
    await waitUntil(() => turns.length === 2);
    turns[1]!.emitDelta("Result discovered before the tool.");
    turns[1]!.emitTool("read");
    turns[1]!.complete();

    await waitUntil(() => turns.length === 3);
    expect(turns[2]!.prompt).toContain("Result discovered before the tool.");
    expect(turns[2]!.prompt).not.toContain("Output: (empty)");
    turns[2]!.complete("noted");
    await waitUntil(() => app.store.getThread(parentId)?.status === "completed");
  });

  it("coalesces concurrent child completions when parent is busy and delivers channel reply with NO_REPLY support", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-wakeup-test-"));
    const { harness, turns, deliveredPrompts } = createControlledHarness();
    const sentMessages: ChannelSendInput[] = [];
    const mockChannels = (): ChannelBridge => ({
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      listConnections: () => [],
      connect: () => Promise.reject(new Error("unused")),
      disconnect: () => Promise.resolve(),
      send: (input) => {
        sentMessages.push(input);
        return Promise.resolve({
          connectionId: "ch_1",
          externalChatId: "42",
          externalThreadId: "",
          messageIds: ["1"],
        });
      },
    });

    const app = createAnvaApp({ home, port: 0, harness, channels: mockChannels });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await app.start();
    await api(app, "POST", "/v1/agents", { slug: "main", name: "Main", harness: "ctrl" });
    await api(app, "POST", "/v1/agents", { slug: "coder", name: "Coder", harness: "alt" });

    // Create parent thread and bind a channel route to it
    const parentAsk = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "main",
      prompt: "busy parent turn",
    });
    const parentId = parentAsk.data.threadId;
    const conn = app.store.createChannelConnection({ platform: "telegram", agentSlug: "main" });
    app.store.upsertChannelRoute({
      connectionId: conn.id,
      externalChatId: "42",
      externalThreadId: "",
      threadId: parentId,
    });
    await waitUntil(() => turns.length === 1);

    // Spawn two async children with notifyParent while parent is busy
    const c1 = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "coder",
      parentThreadId: parentId,
      notifyParent: true,
      prompt: "task 1",
    });
    const c2 = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "coder",
      parentThreadId: parentId,
      notifyParent: true,
      prompt: "task 2",
    });
    await waitUntil(() => turns.length === 3);

    // Both children complete while parent turn[0] is still in flight -> must NOT steer parent
    turns[1]!.complete("result-1");
    turns[2]!.fail("boom-2");
    await waitUntil(
      () =>
        app.store.getThread(c1.data.threadId)?.status === "completed" &&
        app.store.getThread(c2.data.threadId)?.status === "failed",
    );
    expect(turns).toHaveLength(3);
    expect(deliveredPrompts).toHaveLength(3);

    // Finish parent turn[0] -> coalesces c1 + c2 into ONE wakeup turn[3]
    turns[0]!.complete("parent initial done");
    await waitUntil(() => turns.length === 4);
    expect(turns[3]!.prompt).toContain(c1.data.threadId);
    expect(turns[3]!.prompt).toContain(c2.data.threadId);
    expect(turns[3]!.prompt).toContain("result-1");
    expect(turns[3]!.prompt).toContain("boom-2");
    expect(turns[3]!.prompt).toContain("Still running child threads: none");

    // Parent replies to user -> delivered to channel
    turns[3]!.complete("Combined summary for user");
    await waitUntil(() => sentMessages.length === 1);
    expect(sentMessages[0]?.target).toBe(parentId);
    expect(sentMessages[0]?.text).toBe("Combined summary for user");

    // Cross-agent thread read works without agent slug filter
    const readChild = await api<{ readonly agentSlug: string; readonly messages: unknown[] }>(
      app,
      "GET",
      `/v1/threads/${c1.data.threadId}/read`,
    );
    expect(readChild.status).toBe(200);
    expect(readChild.data.agentSlug).toBe("coder");

    // NO_REPLY suppresses channel delivery on wakeup
    const c3 = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "coder",
      parentThreadId: parentId,
      notifyParent: true,
      prompt: "task 3",
    });
    await waitUntil(() => turns.length === 5);
    turns[4]!.complete("quiet result");
    await waitUntil(() => turns.length === 6);
    turns[5]!.complete("NO_REPLY");
    await waitUntil(() => app.store.getThread(parentId)?.status === "completed");
    expect(sentMessages).toHaveLength(1);
    expect(c3.data.threadId).toMatch(/^th_/);
  });

  it("does not wake the parent for opted-out children or children it stops", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-notify-test-"));
    const { harness, turns } = createControlledHarness();
    const app = createAnvaApp({ home, port: 0, harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await app.start();
    await api(app, "POST", "/v1/agents", { slug: "main", name: "Main", harness: "ctrl" });

    const parent = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "main",
      prompt: "init parent",
    });
    const parentId = parent.data.threadId;
    await waitUntil(() => turns.length === 1);
    turns[0]!.complete("ready");
    await waitUntil(() => app.store.getThread(parentId)?.status === "completed");

    const quietChild = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "main",
      parentThreadId: parentId,
      notifyParent: false,
      prompt: "quiet child",
    });
    await waitUntil(() => turns.length === 2);
    turns[1]!.complete("quiet result");
    await waitUntil(() => app.store.getThread(quietChild.data.threadId)?.status === "completed");

    const stoppedChild = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "main",
      parentThreadId: parentId,
      prompt: "to be stopped",
    });
    await waitUntil(() => turns.length === 3);

    const stopRes = await api<{ readonly stopped: boolean }>(
      app,
      "POST",
      `/v1/threads/${stoppedChild.data.threadId}/stop`,
      { requestedByThreadId: parentId },
    );
    expect(stopRes.status).toBe(200);
    expect(stopRes.data.stopped).toBe(true);
    await waitUntil(() => app.store.getThread(stoppedChild.data.threadId)?.status === "aborted");
    const parentStatus = await api<{ readonly thread: { readonly turnSeq: number } }>(
      app,
      "GET",
      `/v1/threads/${parentId}/status`,
    );
    expect(parentStatus.data.thread.turnSeq).toBe(1);
  });

  it("delivers and consumes a fresh restart notice on startup and ignores expired ones", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-restart-notice-"));
    const sent: ChannelSendInput[] = [];
    const makeChannelBridge = (): ChannelBridge => ({
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      listConnections: () => [],
      connect: () => Promise.reject(new Error("unused")),
      disconnect: () => Promise.resolve(),
      send: (input) => {
        sent.push(input);
        return Promise.resolve({
          connectionId: "ch_1",
          externalChatId: "42",
          externalThreadId: "7",
          messageIds: ["m1"],
        });
      },
    });
    const registry = createRuntimeRegistry([
      scriptedRuntime({
        id: "alpha",
        brand: { name: "Alpha", icon: null },
        turn: (turn) => turn.say("ok"),
      }),
    ]);

    const first = createAnvaApp({
      home,
      port: 0,
      harness: createOarHarnessAdapter(registry),
      channels: makeChannelBridge,
    });
    await first.start();
    first.store.createAgent({ slug: "main", name: "Main", defaultHarness: "alpha" });
    const conn = first.store.createChannelConnection({
      platform: "telegram",
      agentSlug: "main",
      botId: "1",
      botName: "@bot",
      envKey: "TELEGRAM_BOT_TOKEN",
    });
    const thread = first.store.createThread({
      agentSlug: "main",
      title: "ops",
      source: "channel",
      harness: "alpha",
    });
    first.store.upsertChannelRoute({
      connectionId: conn.id,
      externalChatId: "42",
      externalThreadId: "7",
      threadId: thread.id,
    });
    await first.stop();

    // Fresh notice -> delivered once and deleted
    writeRestartNotice(first.paths.restartNotice, {
      threadId: thread.id,
      requestedAt: Date.now(),
    });
    const second = createAnvaApp({
      home,
      port: 0,
      harness: createOarHarnessAdapter(registry),
      channels: makeChannelBridge,
    });
    cleanups.push(async () => {
      await second.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await second.start();
    expect(existsSync(second.paths.restartNotice)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      agentSlug: "main",
      target: thread.id,
    });
    expect(sent[0]?.text).toContain("Anva daemon restarted");
    await second.stop();

    // Expired notice -> deleted without sending
    writeRestartNotice(first.paths.restartNotice, {
      threadId: thread.id,
      requestedAt: Date.now() - 10 * 60_000,
    });
    const third = createAnvaApp({
      home,
      port: 0,
      harness: createOarHarnessAdapter(registry),
      channels: makeChannelBridge,
    });
    await third.start();
    expect(existsSync(third.paths.restartNotice)).toBe(false);
    expect(sent).toHaveLength(1);
    await third.stop();
  });

  it("exposes effort levels, validates and switches per-thread effort, resets on model switch/default, and recovers from OAR option refusals", async () => {
    const openedEfforts: Array<string | undefined> = [];
    const rejectEfforts = new Set<string>();
    const { app } = setupApp({
      openedEfforts,
      rejectEfforts,
      onTurn: (turn) => {
        const effort = openedEfforts.at(-1) ?? "default";
        turn.say(`echo:${turn.input}|model=${turn.options.model ?? "default"}|effort=${effort}`);
      },
    });
    await app.start();

    // 1. Model catalog exposes effortLevels & defaultEffort
    const catalog = await api<{
      readonly kind: string;
      readonly models: readonly {
        readonly id: string;
        readonly effortLevels?: readonly string[];
        readonly defaultEffort?: string;
      }[];
    }>(app, "GET", "/v1/harnesses/alpha/models");
    expect(catalog.status).toBe(200);
    expect(catalog.data.models.find((m) => m.id === "alpha-1")).toMatchObject({
      effortLevels: ["low", "medium", "high", "xhigh"],
      defaultEffort: "medium",
    });

    await api(app, "POST", "/v1/agents", { slug: "thinker", name: "Thinker", harness: "alpha" });

    // 2. New thread with explicit effort applies it; invalid effort fails fast without creating a thread
    const turn1 = await api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { agent: "thinker", prompt: "first", effort: "high", wait: true },
    );
    expect(turn1.status).toBe(200);
    expect(turn1.data.reply).toBe("echo:first|model=default|effort=high");

    const threadsBefore = app.store.listThreads({ agentSlug: "thinker" }).length;
    const badAsk = await api<{ readonly error: string }>(app, "POST", "/v1/ask", {
      agent: "thinker",
      prompt: "bad",
      effort: "galaxy-brain",
      wait: true,
    });
    expect(badAsk.status).toBe(400);
    expect(badAsk.data.error).toBe("effort_not_supported");
    expect(app.store.listThreads({ agentSlug: "thinker" }).length).toBe(threadsBefore);

    // 3. PATCH /v1/threads/:id/effort validates, applies on resume, and surfaces activeEffort
    const badSwitch = await api<{ readonly error: string }>(
      app,
      "PATCH",
      `/v1/threads/${turn1.data.threadId}/effort`,
      { effort: "nope" },
    );
    expect(badSwitch.status).toBe(400);
    expect(badSwitch.data.error).toBe("effort_not_supported");

    const switchXHigh = await api<{ readonly thread: { readonly effort: string | null } }>(
      app,
      "PATCH",
      `/v1/threads/${turn1.data.threadId}/effort`,
      { effort: "xhigh" },
    );
    expect(switchXHigh.status).toBe(200);
    expect(switchXHigh.data.thread.effort).toBe("xhigh");

    const turn2 = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      prompt: "second",
      wait: true,
    });
    expect(turn2.data.reply).toBe("echo:second|model=default|effort=xhigh");

    const status = await api<{ readonly runtime: { readonly activeEffort: string | null } }>(
      app,
      "GET",
      `/v1/threads/${turn1.data.threadId}/status`,
    );
    expect(status.data.runtime.activeEffort).toBe("xhigh");

    // 4. Switching to alpha-2 (max high, defaultEffort=medium) resets incompatible xhigh to medium on resume
    const switchModelReset = await api<{
      readonly thread: { readonly model: string | null; readonly effort: string | null };
    }>(app, "PATCH", `/v1/threads/${turn1.data.threadId}/model`, { model: "alpha-2" });
    expect(switchModelReset.data.thread).toMatchObject({ model: "alpha-2", effort: "medium" });

    const turn3 = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      prompt: "third",
      wait: true,
    });
    expect(turn3.data.reply).toBe("echo:third|model=alpha-2|effort=medium");

    // 5. Resetting effort to default (null) on a resumed thread explicitly applies model defaultEffort
    await api(app, "PATCH", `/v1/threads/${turn1.data.threadId}/effort`, { effort: "high" });
    await api(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      prompt: "run-high",
      wait: true,
    });
    const resetResumed = await api<{ readonly thread: { readonly effort: string | null } }>(
      app,
      "PATCH",
      `/v1/threads/${turn1.data.threadId}/effort`,
      { effort: null },
    );
    expect(resetResumed.data.thread.effort).toBe("medium");

    const afterReset = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      prompt: "after-reset",
      wait: true,
    });
    expect(afterReset.data.reply).toBe("echo:after-reset|model=alpha-2|effort=medium");

    // 6. Combined model + effort override via POST /v1/ask validates effort against the new model
    const combined = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      model: "alpha-1",
      effort: "xhigh",
      prompt: "fourth",
      wait: true,
    });
    expect(combined.status).toBe(200);
    expect(combined.data.reply).toBe("echo:fourth|model=alpha-1|effort=xhigh");

    // 7. effortUnavailableReason preserves effort on switch and defers confirmation to OAR
    const switchUnknown = await api<{
      readonly thread: { readonly model: string | null; readonly effort: string | null };
    }>(app, "PATCH", `/v1/threads/${turn1.data.threadId}/model`, { model: "alpha-4" });
    expect(switchUnknown.data.thread).toMatchObject({ model: "alpha-4", effort: "xhigh" });

    // 8. OAR UnsupportedOptionError on effort returns 400 effort_not_supported (not session_resume_failed)
    rejectEfforts.add("xhigh");
    const refused = await api<{ readonly error: string; readonly next: string }>(
      app,
      "POST",
      "/v1/ask",
      { threadId: turn1.data.threadId, prompt: "try-refused", wait: true },
    );
    expect(refused.status).toBe(400);
    expect(refused.data.error).toBe("effort_not_supported");
    expect(refused.data.next).toContain("/effort");

    rejectEfforts.delete("xhigh");
    await api(app, "PATCH", `/v1/threads/${turn1.data.threadId}/effort`, { effort: "low" });
    const recovered = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      prompt: "recovered",
      wait: true,
    });
    expect(recovered.status).toBe(200);
    expect(recovered.data.reply).toBe("echo:recovered|model=alpha-4|effort=low");

    // 9. Model without effortLevels (and no effortUnavailableReason) clears effort and rejects changes
    const switchNoEffort = await api<{
      readonly thread: { readonly model: string | null; readonly effort: string | null };
    }>(app, "PATCH", `/v1/threads/${turn1.data.threadId}/model`, { model: "alpha-3" });
    expect(switchNoEffort.data.thread).toMatchObject({ model: "alpha-3", effort: null });

    const unsupportedEffort = await api<{ readonly error: string }>(
      app,
      "PATCH",
      `/v1/threads/${turn1.data.threadId}/effort`,
      { effort: "low" },
    );
    expect(unsupportedEffort.status).toBe(400);
    expect(unsupportedEffort.data.error).toBe("effort_not_supported");
  });
});

describe("noEnv rejection and prompt snapshot freezing", () => {
  it("rejects noEnv harnesses on agent create, agent update, and ask", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-noenv-reject-"));
    const harness: HarnessAdapter = {
      has: (id) => id === "ok" || id === "noenv",
      refusesEnv: (id) => id === "noenv",
      catalog: () => Promise.resolve([]),
      probe: (id) =>
        Promise.resolve({
          id,
          name: id,
          installed: true,
          noEnv: id === "noenv",
          auth: { kind: "signed_in" },
        }),
      models: () => Promise.resolve({ kind: "ok", models: [{ id: "m-2", name: "M2" }] }),
      open: () => Promise.reject(new Error("should not open")),
    };
    const app = createAnvaApp({ home, port: 0, harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    const createBad = await api<{ readonly error: string }>(app, "POST", "/v1/agents", {
      slug: "bad",
      name: "Bad",
      harness: "noenv",
    });
    expect(createBad.status).toBe(400);
    expect(createBad.data.error).toBe("harness_unsupported");

    const createOk = await api(app, "POST", "/v1/agents", {
      slug: "good",
      name: "Good",
      harness: "ok",
    });
    expect(createOk.status).toBe(201);

    const patchBad = await api<{ readonly error: string }>(app, "PATCH", "/v1/agents/good", {
      harness: "noenv",
    });
    expect(patchBad.status).toBe(400);
    expect(patchBad.data.error).toBe("harness_unsupported");

    const askBad = await api<{ readonly error: string }>(app, "POST", "/v1/ask", {
      agent: "good",
      harness: "noenv",
      prompt: "hello",
      wait: true,
    });
    expect(askBad.status).toBe(400);
    expect(askBad.data.error).toBe("harness_unsupported");
  });

  function createPromptCacheHarness(
    options: {
      readonly noAppendSystemPrompt?: boolean;
      readonly compactOutcome?: () => HarnessCompactResult | Promise<HarnessCompactResult>;
      readonly onDispose?: (sessionId: string) => Promise<void> | void;
    } = {},
  ) {
    let seq = 0;
    const opens: Array<{
      readonly sessionId: string;
      readonly resume: string | null;
      readonly appendSystemPrompt: string | undefined;
    }> = [];
    const disposes: string[] = [];
    const deliveredTexts: Array<{ readonly sessionId: string; readonly text: string }> = [];
    const compactCalls: Array<{
      readonly sessionId: string;
      readonly appendSystemPrompt: string | undefined;
    }> = [];
    let latestCallbacks: HarnessSessionCallbacks | null = null;
    let holdNextTurn: (() => void) | null = null;
    let deferNextTurn = false;

    const harness: HarnessAdapter = {
      has: (id) => id === "cache-mock",
      refusesEnv: () => false,
      manualCompaction: () => ({ kind: "supported", activeTurn: "reject" }),
      catalog: () => Promise.resolve([]),
      probe: (id) =>
        Promise.resolve({
          id,
          name: id,
          installed: true,
          noEnv: false,
          auth: { kind: "signed_in" },
        }),
      models: () => Promise.resolve({ kind: "ok", models: [{ id: "m-2", name: "M2" }] }),
      open: (openOpts: HarnessOpenOptions, callbacks: HarnessSessionCallbacks) => {
        seq += 1;
        const sessionId = openOpts.resume ?? `sess-${seq}`;
        opens.push({
          sessionId,
          resume: openOpts.resume ?? null,
          appendSystemPrompt: openOpts.appendSystemPrompt,
        });
        latestCallbacks = callbacks;
        let running = false;

        const handle: HarnessSessionHandle = {
          id: sessionId,
          noAppendSystemPrompt: options.noAppendSystemPrompt,
          supportsImages: false,
          deliver: (text: string) => {
            deliveredTexts.push({ sessionId, text });
            running = true;
            const finish = () => {
              running = false;
              callbacks.onTextDelta(`ok:${text}`);
              callbacks.onTurnEnded({ kind: "completed" });
            };
            if (deferNextTurn) {
              deferNextTurn = false;
              holdNextTurn = finish;
            } else {
              queueMicrotask(finish);
            }
            return Promise.resolve("prompted");
          },
          abort: () => {
            running = false;
            callbacks.onTurnEnded({ kind: "aborted" });
            return Promise.resolve();
          },
          compact: async () => {
            compactCalls.push({
              sessionId,
              appendSystemPrompt: openOpts.appendSystemPrompt,
            });
            return (await options.compactOutcome?.()) ?? { kind: "completed" };
          },
          dispose: async () => {
            disposes.push(sessionId);
            await options.onDispose?.(sessionId);
          },
          contextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
          activeModel: () => openOpts.model ?? null,
          isRunning: () => running,
        };
        return Promise.resolve(handle);
      },
    };

    return {
      harness,
      opens,
      disposes,
      deliveredTexts,
      compactCalls,
      deferNextTurn: () => {
        deferNextTurn = true;
      },
      finishHeldTurn: () => {
        const fn = holdNextTurn;
        holdNextTurn = null;
        fn?.();
      },
      emitCompactionEnded: (outcome: "completed" | "aborted" | "failed") => {
        latestCallbacks?.onCompactionEnded?.(outcome);
      },
    };
  }

  it("freezes snapshots across restarts, deduplicates identical snapshots, and backfills legacy threads", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-prompt-freeze-"));
    const mock1 = createPromptCacheHarness();
    const app1 = createAnvaApp({ home, port: 0, harness: mock1.harness });
    await app1.start();

    await api(app1, "POST", "/v1/agents", {
      slug: "assistant",
      name: "Assistant",
      harness: "cache-mock",
      persona: "Persona v1",
    });
    const memPath = join(app1.paths.agentHome("assistant"), "MEMORY.md");
    writeFileSync(memPath, "# Memory v1\n", "utf8");

    // Two threads opened with identical disk files share the same snapshot hash
    const t1 = await api<{ readonly threadId: string }>(app1, "POST", "/v1/ask", {
      agent: "assistant",
      prompt: "hi 1",
      wait: true,
    });
    const t2 = await api<{ readonly threadId: string }>(app1, "POST", "/v1/ask", {
      agent: "assistant",
      prompt: "hi 2",
      wait: true,
    });
    const rec1 = app1.store.getThread(t1.data.threadId);
    const rec2 = app1.store.getThread(t2.data.threadId);
    expect(rec1?.promptSnapshotHash).toBeTruthy();
    expect(rec1?.promptSnapshotHash).toBe(rec2?.promptSnapshotHash);
    expect(mock1.opens[0]?.appendSystemPrompt).toContain("# Memory v1");
    expect(mock1.opens[0]?.appendSystemPrompt?.indexOf("<anva_runtime>")).toBeLessThan(
      mock1.opens[0]?.appendSystemPrompt?.indexOf("<memory_snapshot>") ?? -1,
    );

    // Simulate a legacy thread (nativeSessionId present, promptSnapshotHash NULL)
    app1.store.setThreadPromptSnapshotHash(t2.data.threadId, null);

    await app1.stop();

    // Update MEMORY.md while daemon is offline
    writeFileSync(memPath, "# Memory v2\n", "utf8");

    // Restart daemon with a fresh harness instance
    const mock2 = createPromptCacheHarness();
    const app2 = createAnvaApp({ home, port: 0, harness: mock2.harness });
    cleanups.push(async () => {
      await app2.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app2.start();

    // Resuming t1 reuses the byte-identical frozen v1 snapshot
    await api(app2, "POST", "/v1/ask", {
      threadId: t1.data.threadId,
      prompt: "resume t1",
      wait: true,
    });
    expect(mock2.opens[0]?.appendSystemPrompt).toBe(mock1.opens[0]?.appendSystemPrompt);
    expect(mock2.opens[0]?.appendSystemPrompt).toContain("# Memory v1");

    // New thread t3 gets the updated v2 snapshot
    const t3 = await api<{ readonly threadId: string }>(app2, "POST", "/v1/ask", {
      agent: "assistant",
      prompt: "fresh t3",
      wait: true,
    });
    expect(mock2.opens[1]?.appendSystemPrompt).toContain("# Memory v2");
    expect(app2.store.getThread(t3.data.threadId)?.promptSnapshotHash).not.toBe(
      rec1?.promptSnapshotHash,
    );

    // Legacy thread t2 backfills v2 on its first resume, then stays frozen across v3 edits
    await api(app2, "POST", "/v1/ask", {
      threadId: t2.data.threadId,
      prompt: "legacy resume 1",
      wait: true,
    });
    const backfilledHash = app2.store.getThread(t2.data.threadId)?.promptSnapshotHash;
    expect(backfilledHash).toBe(app2.store.getThread(t3.data.threadId)?.promptSnapshotHash);

    writeFileSync(memPath, "# Memory v3\n", "utf8");
    await app2.threads.switchModel(t2.data.threadId, "m-2");
    await api(app2, "POST", "/v1/ask", {
      threadId: t2.data.threadId,
      prompt: "legacy resume 2",
      wait: true,
    });
    expect(mock2.opens[3]?.appendSystemPrompt).toContain("# Memory v2");
    expect(mock2.opens[3]?.appendSystemPrompt).not.toContain("# Memory v3");
  });

  it("skips persisting prompt_snapshots for noAppendSystemPrompt harnesses", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-no-append-snap-"));
    const mock = createPromptCacheHarness({ noAppendSystemPrompt: true });
    const app = createAnvaApp({ home, port: 0, harness: mock.harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    await api(app, "POST", "/v1/agents", { slug: "dev", name: "Dev", harness: "cache-mock" });
    const t = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "dev",
      prompt: "first",
      wait: true,
    });
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).toBeNull();
  });

  it("refreshes prompt after successful manual compact, skips recycle when unchanged, and keeps snapshot on failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-compact-refresh-"));
    let nextOutcome: HarnessCompactResult = { kind: "completed" };
    const mock = createPromptCacheHarness({ compactOutcome: () => nextOutcome });
    const app = createAnvaApp({ home, port: 0, harness: mock.harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    await api(app, "POST", "/v1/agents", { slug: "pi-agent", name: "Pi", harness: "cache-mock" });
    const memPath = join(app.paths.agentHome("pi-agent"), "MEMORY.md");
    writeFileSync(memPath, "# Memory v1\n", "utf8");

    const t = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "pi-agent",
      prompt: "turn 1",
      wait: true,
    });
    const hashV1 = app.store.getThread(t.data.threadId)?.promptSnapshotHash;

    // Compact with unchanged disk files keeps the warm session alive (no dispose/reopen)
    const compactUnchanged = await app.threads.compactThread(t.data.threadId);
    expect(compactUnchanged.kind).toBe("completed");
    expect(mock.disposes).toHaveLength(0);
    expect(mock.opens).toHaveLength(1);

    // Failed compact keeps the existing frozen snapshot and warm session intact
    writeFileSync(memPath, "# Memory v2\n", "utf8");
    nextOutcome = { kind: "failed", code: "native_failed", reason: "boom" };
    const failedCompact = await app.threads.compactThread(t.data.threadId);
    expect(failedCompact.kind).toBe("failed");
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).toBe(hashV1);
    expect(mock.disposes).toHaveLength(0);

    // Successful compact runs on the old warm session first, then clears hash and recycles
    nextOutcome = { kind: "completed" };
    const compactChanged = await app.threads.compactThread(t.data.threadId);
    expect(compactChanged.kind).toBe("completed");
    expect(mock.compactCalls[2]?.appendSystemPrompt).toContain("# Memory v1");
    expect(mock.disposes).toHaveLength(1);
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).toBeNull();

    // Next message reopens with v2 and freezes the new hash
    await api(app, "POST", "/v1/ask", {
      threadId: t.data.threadId,
      prompt: "turn 2",
      wait: true,
    });
    expect(mock.opens).toHaveLength(2);
    expect(mock.opens[1]?.appendSystemPrompt).toContain("# Memory v2");
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).not.toBe(hashV1);
  });

  it("refreshes prompt after auto compaction ends once the active turn finishes", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-auto-compact-"));
    const mock = createPromptCacheHarness();
    const app = createAnvaApp({ home, port: 0, harness: mock.harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    await api(app, "POST", "/v1/agents", {
      slug: "auto-pi",
      name: "AutoPi",
      harness: "cache-mock",
    });
    const memPath = join(app.paths.agentHome("auto-pi"), "MEMORY.md");
    writeFileSync(memPath, "# Memory v1\n", "utf8");

    const t = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "auto-pi",
      prompt: "turn 1",
      wait: true,
    });
    const hashV1 = app.store.getThread(t.data.threadId)?.promptSnapshotHash;

    // Start turn 2 and emit auto compaction mid-turn after MEMORY.md changes
    writeFileSync(memPath, "# Memory v2\n", "utf8");
    mock.deferNextTurn();
    const turn2Promise = api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: t.data.threadId,
      prompt: "turn 2",
      wait: true,
    });
    await waitUntil(() => app.threads.getThreadRuntimeStatus(t.data.threadId).running);

    mock.emitCompactionEnded("completed");
    // Must not recycle mid-turn
    expect(mock.disposes).toHaveLength(0);
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).toBe(hashV1);

    // Finish turn 2: session recycles right after turn end
    mock.finishHeldTurn();
    const turn2 = await turn2Promise;
    expect(turn2.status).toBe(200);
    expect(mock.disposes).toHaveLength(1);
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).toBeNull();

    // Turn 3 reopens with v2 and freezes the new snapshot
    await api(app, "POST", "/v1/ask", {
      threadId: t.data.threadId,
      prompt: "turn 3",
      wait: true,
    });
    expect(mock.opens).toHaveLength(2);
    expect(mock.opens[1]?.appendSystemPrompt).toContain("# Memory v2");
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).not.toBe(hashV1);
  });

  it("serializes concurrent compact and ask calls while an async recycle dispose is in flight", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-recycle-race-"));
    let releaseDispose: (() => void) | null = null;
    let deferFirstDispose = true;
    const mock = createPromptCacheHarness({
      onDispose: () => {
        if (!deferFirstDispose) {
          return;
        }
        deferFirstDispose = false;
        return new Promise<void>((resolve) => {
          releaseDispose = resolve;
        });
      },
    });
    const app = createAnvaApp({ home, port: 0, harness: mock.harness });
    cleanups.push(async () => {
      releaseDispose?.();
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    await api(app, "POST", "/v1/agents", { slug: "race", name: "Race", harness: "cache-mock" });
    const memPath = join(app.paths.agentHome("race"), "MEMORY.md");
    writeFileSync(memPath, "# Memory v1\n", "utf8");

    const t = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "race",
      prompt: "turn 1",
      wait: true,
    });

    // Trigger idle auto-compaction recycle so dispose() stays pending
    writeFileSync(memPath, "# Memory v2\n", "utf8");
    mock.emitCompactionEnded("completed");
    await waitUntil(() => releaseDispose !== null);

    // Two concurrent compacts + one ask during recycle: only first compact wins
    const compact1 = app.threads.compactThread(t.data.threadId);
    const compact2 = app.threads.compactThread(t.data.threadId);
    const concurrentAsk = app.threads.ask({ threadId: t.data.threadId, prompt: "during compact" });

    await expect(compact2).rejects.toMatchObject({ code: "thread_busy", status: 409 });
    await expect(concurrentAsk).rejects.toMatchObject({ code: "thread_busy", status: 409 });

    releaseDispose!();
    const res1 = await compact1;
    expect(res1.kind).toBe("completed");
    expect(mock.compactCalls).toHaveLength(1);
    expect(mock.opens).toHaveLength(2);
    expect(mock.opens[1]?.appendSystemPrompt).toContain("# Memory v2");
  });

  it("serializes synchronous ask -> compact and compact -> ask races on a warm idle session", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-warm-ask-compact-race-"));
    const mock = createPromptCacheHarness();
    const app = createAnvaApp({ home, port: 0, harness: mock.harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    await api(app, "POST", "/v1/agents", { slug: "warm", name: "Warm", harness: "cache-mock" });
    const memPath = join(app.paths.agentHome("warm"), "MEMORY.md");
    writeFileSync(memPath, "# Memory v1\n", "utf8");

    const t = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "warm",
      prompt: "warmup",
      wait: true,
    });

    // Reverse race: ask fires first on warm idle session, compact fires in the same tick
    writeFileSync(memPath, "# Memory v2\n", "utf8");
    const askFirst = app.threads.ask({ threadId: t.data.threadId, prompt: "ask-wins" });
    const compactSecond = app.threads.compactThread(t.data.threadId);

    await expect(compactSecond).rejects.toMatchObject({ code: "thread_busy", status: 409 });
    const askResult = await askFirst;
    expect(askResult.async).toBe(false);
    expect(mock.compactCalls).toHaveLength(0);

    // Forward race on warm idle session: compact fires first, ask fires in the same tick
    const compactFirst = app.threads.compactThread(t.data.threadId);
    const askSecond = app.threads.ask({ threadId: t.data.threadId, prompt: "should-reject" });

    await expect(askSecond).rejects.toMatchObject({ code: "thread_busy", status: 409 });
    const compactResult = await compactFirst;
    expect(compactResult.kind).toBe("completed");
    // Rejected ask must not have persisted a stray user message
    const storedUsers = app.store
      .listMessages(t.data.threadId, 20)
      .filter((m) => m.role === "user")
      .map((m) => m.content);
    expect(storedUsers).toEqual(["warmup", "ask-wins"]);
  });

  it("delivers child completion notices after a parent thread finishes manual compaction", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-parent-compact-notice-"));
    let releaseCompact: (() => void) | null = null;
    const mock = createPromptCacheHarness({
      compactOutcome: () =>
        new Promise<HarnessCompactResult>((resolve) => {
          releaseCompact = () => resolve({ kind: "completed" });
        }),
    });
    const app = createAnvaApp({ home, port: 0, harness: mock.harness });
    cleanups.push(async () => {
      releaseCompact?.();
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    await api(app, "POST", "/v1/agents", { slug: "parent", name: "Parent", harness: "cache-mock" });
    const parent = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "parent",
      prompt: "start parent",
      wait: true,
    });

    // Hold parent inside manual compact
    const compactPromise = app.threads.compactThread(parent.data.threadId);
    await waitUntil(() => releaseCompact !== null);

    // Complete a child thread while parent is compacting
    await api(app, "POST", "/v1/ask", {
      agent: "parent",
      parentThreadId: parent.data.threadId,
      prompt: "child work",
    });
    await waitUntil(() => mock.deliveredTexts.some((entry) => entry.text === "child work"));

    // Child notice must not be delivered yet while parent is compacting
    expect(
      mock.deliveredTexts.some((entry) => entry.text.includes("<child_thread_notifications>")),
    ).toBe(false);

    // Finish compaction -> parent wakes up and receives the notice exactly once
    releaseCompact!();
    const compactRes = await compactPromise;
    expect(compactRes.kind).toBe("completed");
    await waitUntil(() =>
      mock.deliveredTexts.some((entry) => entry.text.includes("<child_thread_notifications>")),
    );
    const notices = mock.deliveredTexts.filter((entry) =>
      entry.text.includes("<child_thread_notifications>"),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).toContain("ok:child work");
  });

  it("isolates auto-refresh disk errors so the active turn still settles and later turns retry refresh", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-refresh-error-"));
    const mock = createPromptCacheHarness();
    const app = createAnvaApp({ home, port: 0, harness: mock.harness });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    await api(app, "POST", "/v1/agents", { slug: "err-pi", name: "ErrPi", harness: "cache-mock" });
    const memPath = join(app.paths.agentHome("err-pi"), "MEMORY.md");
    writeFileSync(memPath, "# Memory v1\n", "utf8");

    const t = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "err-pi",
      prompt: "turn 1",
      wait: true,
    });
    const hashV1 = app.store.getThread(t.data.threadId)?.promptSnapshotHash;

    // Make MEMORY.md unreadable (replace file with directory -> EISDIR) mid-turn after auto compact
    mock.deferNextTurn();
    const turn2Promise = api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: t.data.threadId,
      prompt: "turn 2",
      wait: true,
    });
    await waitUntil(() => app.threads.getThreadRuntimeStatus(t.data.threadId).running);
    mock.emitCompactionEnded("completed");
    rmSync(memPath, { force: true });
    mkdirSync(memPath);

    mock.finishHeldTurn();
    const turn2 = await turn2Promise;
    expect(turn2.status).toBe(200);
    expect(turn2.data.reply).toBe("ok:turn 2");
    expect(mock.disposes).toHaveLength(0);
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).toBe(hashV1);

    // Restore MEMORY.md as a regular file with v2: next turn completion retries and recycles
    rmSync(memPath, { recursive: true, force: true });
    writeFileSync(memPath, "# Memory v2\n", "utf8");
    await api(app, "POST", "/v1/ask", {
      threadId: t.data.threadId,
      prompt: "turn 3",
      wait: true,
    });
    expect(mock.disposes).toHaveLength(1);
    expect(app.store.getThread(t.data.threadId)?.promptSnapshotHash).toBeNull();

    // Turn 4 reopens with v2
    await api(app, "POST", "/v1/ask", {
      threadId: t.data.threadId,
      prompt: "turn 4",
      wait: true,
    });
    expect(mock.opens).toHaveLength(2);
    expect(mock.opens[1]?.appendSystemPrompt).toContain("# Memory v2");
  });

  it("migrates a real v6 SQLite database to v7, preserves legacy threads, and backfills on resume", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-v6-migrate-"));
    const dbPath = join(home, "anva.db");
    const agentHome = join(home, "agents", "legacy");
    mkdirSync(agentHome, { recursive: true });
    writeFileSync(join(agentHome, "PERSONA.md"), "Legacy Persona\n", "utf8");
    writeFileSync(join(agentHome, "MEMORY.md"), "# Legacy Memory v1\n", "utf8");

    // Create a genuine v6 database before opening AnvaApp
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    raw.exec(SCHEMA_MIGRATIONS_SQL);
    const now = Date.now();
    for (const migration of MIGRATIONS.filter((m) => m.version <= 6)) {
      raw.exec(migration.sql);
      raw
        .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, now);
    }
    raw
      .prepare(
        "INSERT INTO agents (slug, name, default_harness, default_model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("legacy", "Legacy", "cache-mock", null, now, now);
    raw
      .prepare(
        "INSERT INTO threads (id, agent_slug, parent_thread_id, title, source, harness, model, effort, native_session_id, status, last_error, turn_seq, last_turn_started_at, last_turn_ended_at, last_activity_at, created_at, updated_at) VALUES (?, ?, NULL, ?, 'cli', ?, NULL, NULL, ?, 'completed', NULL, 1, ?, ?, ?, ?, ?)",
      )
      .run(
        "th_legacy_v6",
        "legacy",
        "Old Thread",
        "cache-mock",
        "native-v6-1",
        now,
        now,
        now,
        now,
        now,
      );
    raw.close();

    // Boot v7 app against the v6 DB
    const mock1 = createPromptCacheHarness();
    const app1 = createAnvaApp({ home, port: 0, harness: mock1.harness });
    await app1.start();

    const upgraded = app1.store.getThread("th_legacy_v6");
    expect(upgraded?.nativeSessionId).toBe("native-v6-1");
    expect(upgraded?.promptSnapshotHash).toBeNull();

    // First resume backfills and freezes Legacy Memory v1
    await api(app1, "POST", "/v1/ask", {
      threadId: "th_legacy_v6",
      prompt: "first resume",
      wait: true,
    });
    const backfilledHash = app1.store.getThread("th_legacy_v6")?.promptSnapshotHash;
    expect(backfilledHash).toBeTruthy();
    expect(mock1.opens[0]?.appendSystemPrompt).toContain("# Legacy Memory v1");
    await app1.stop();

    // Edit MEMORY.md and restart -> legacy thread stays frozen on v1
    writeFileSync(join(agentHome, "MEMORY.md"), "# Legacy Memory v2\n", "utf8");
    const mock2 = createPromptCacheHarness();
    const app2 = createAnvaApp({ home, port: 0, harness: mock2.harness });
    cleanups.push(async () => {
      await app2.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app2.start();

    await api(app2, "POST", "/v1/ask", {
      threadId: "th_legacy_v6",
      prompt: "second resume",
      wait: true,
    });
    expect(app2.store.getThread("th_legacy_v6")?.promptSnapshotHash).toBe(backfilledHash);
    expect(mock2.opens[0]?.appendSystemPrompt).toBe(mock1.opens[0]?.appendSystemPrompt);
    expect(mock2.opens[0]?.appendSystemPrompt).not.toContain("# Legacy Memory v2");
  });
});

describe("daemon error logging", () => {
  it("logs unexpected HTTP 500 errors and topic-rename failures without logging routine 4xx errors", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-log-http-"));
    const lines: string[] = [];
    const logger = createStderrLogger({ write: (line) => lines.push(line) });

    const harness: HarnessAdapter = {
      has: (id) => id === "mock",
      refusesEnv: () => false,
      catalog: () =>
        Promise.reject(new Error("catalog exploded with Bearer secret_token_12345678")),
      probe: () =>
        Promise.resolve({
          id: "mock",
          name: "Mock",
          installed: true,
          noEnv: false,
          auth: { kind: "signed_in" },
        }),
      models: () => Promise.resolve({ kind: "ok", models: [] }),
      open: () => Promise.reject(new Error("unused")),
    };

    const app = createAnvaApp({
      home,
      port: 0,
      harness,
      logger,
      channels: (): ChannelBridge => ({
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(),
        listConnections: () => [],
        connect: () => Promise.reject(new Error("unused")),
        disconnect: () => Promise.resolve(),
        send: () => Promise.reject(new Error("unused")),
        renameThreadTopic: () => Promise.reject(new Error("telegram rename boom")),
      }),
    });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    // Routine 401 and 404 errors must stay quiet
    const unauth = await fetch(`${app.url}/v1/agents`);
    expect(unauth.status).toBe(401);
    const notFound = await api(app, "GET", "/v1/threads/th_missing");
    expect(notFound.status).toBe(404);
    expect(lines).toHaveLength(0);

    // Unexpected 500 is logged with redacted error detail
    const serverErr = await api(app, "GET", "/v1/harnesses");
    expect(serverErr.status).toBe(500);
    expect(lines).toHaveLength(1);
    const httpLog = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(httpLog.event).toBe("http.internal_error");
    expect(httpLog.method).toBe("GET");
    expect(httpLog.path).toBe("/v1/harnesses");
    expect(httpLog.status).toBe(500);
    expect(httpLog.error).toBe("catalog exploded with Bearer [REDACTED]");
    expect(lines[0]).not.toContain("secret_token_12345678");

    // Topic rename failure on PATCH /v1/threads/:id/title is logged without failing the request
    await api(app, "POST", "/v1/agents", { slug: "a", name: "A", harness: "mock" });
    const thread = app.store.createThread({
      agentSlug: "a",
      title: "Old",
      source: "channel",
      harness: "mock",
    });
    const renamed = await api(app, "PATCH", `/v1/threads/${thread.id}/title`, { title: "New" });
    expect(renamed.status).toBe(200);
    expect(lines).toHaveLength(2);
    const renameLog = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(renameLog.event).toBe("channel.topic_rename_failed");
    expect(renameLog.threadId).toBe(thread.id);
    expect(renameLog.error).toBe("telegram rename boom");
  });

  it("logs restart-notice delivery, background-reply delivery, parent-wakeup, and prompt-refresh failures", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-log-runtime-"));
    const lines: string[] = [];
    const logger = createStderrLogger({ write: (line) => lines.push(line) });
    const parsedLogs = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

    let failParentOpen = false;
    let triggerAutoCompactOnNextTurn = false;
    const harness: HarnessAdapter = {
      has: (id) => id === "mock",
      refusesEnv: () => false,
      catalog: () => Promise.resolve([]),
      probe: () =>
        Promise.resolve({
          id: "mock",
          name: "Mock",
          installed: true,
          noEnv: false,
          auth: { kind: "signed_in" },
        }),
      models: () => Promise.resolve({ kind: "ok", models: [] }),
      open: (openOpts, callbacks) => {
        if (failParentOpen && openOpts.resume === "sess_parent_fail") {
          return Promise.reject(new Error("parent resume exploded"));
        }
        const id = openOpts.resume ?? `sess_${Math.random().toString(36).slice(2, 8)}`;
        const handle: HarnessSessionHandle = {
          id,
          supportsImages: false,
          deliver: (text) => {
            queueMicrotask(() => {
              if (triggerAutoCompactOnNextTurn) {
                triggerAutoCompactOnNextTurn = false;
                callbacks.onCompactionEnded?.("completed");
              }
              callbacks.onTextDelta(`reply:${text}`);
              callbacks.onTurnEnded({ kind: "completed" });
            });
            return Promise.resolve("prompted");
          },
          abort: () => Promise.resolve(),
          dispose: () => Promise.resolve(),
          contextUsage: () => null,
          activeModel: () => "mock-1",
          isRunning: () => false,
        };
        return Promise.resolve(handle);
      },
    };

    let sendShouldFail = true;
    const mockChannels = (): ChannelBridge => ({
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      listConnections: () => [],
      connect: () => Promise.reject(new Error("unused")),
      disconnect: () => Promise.resolve(),
      send: () => {
        if (sendShouldFail) {
          return Promise.reject(
            new Error("send failed at https://api.telegram.org/bot12345:SECRET/sendRichMessage"),
          );
        }
        return Promise.resolve({
          connectionId: "ch_1",
          externalChatId: "42",
          externalThreadId: "",
          messageIds: ["m1"],
        });
      },
    });

    // Seed agent, channel-bound thread, and fresh restart notice before app.start()
    const seedPaths = resolveAnvaPaths(home);
    mkdirSync(seedPaths.agentHome("ops"), { recursive: true });
    writeFileSync(join(seedPaths.agentHome("ops"), "MEMORY.md"), "# v1\n", "utf8");
    const seedStore = new AnvaStore(seedPaths.db);
    seedStore.createAgent({ slug: "ops", name: "Ops", defaultHarness: "mock" });
    const conn = seedStore.createChannelConnection({
      platform: "telegram",
      agentSlug: "ops",
      botId: "777",
      botName: "@bot",
      envKey: "TELEGRAM_BOT_TOKEN",
    });
    const boundParent = seedStore.createThread({
      agentSlug: "ops",
      title: "Bound Parent",
      source: "channel",
      harness: "mock",
    });
    seedStore.upsertChannelRoute({
      connectionId: conn.id,
      externalChatId: "42",
      externalThreadId: "",
      threadId: boundParent.id,
    });
    seedStore.close();
    writeRestartNotice(seedPaths.restartNotice, {
      threadId: boundParent.id,
      requestedAt: Date.now(),
    });

    const app = createAnvaApp({
      home,
      port: 0,
      harness,
      channels: mockChannels,
      logger,
    });
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await app.start();

    // 1. Restart notice failure logged & token redacted
    expect(parsedLogs().some((l) => l.event === "app.restart_notice_failed")).toBe(true);
    const restartLog = parsedLogs().find((l) => l.event === "app.restart_notice_failed")!;
    expect(restartLog.threadId).toBe(boundParent.id);
    expect(restartLog.error).toBe(
      "send failed at https://api.telegram.org/bot[REDACTED]/sendRichMessage",
    );

    // 2. Background reply delivery failure on child completion wakeup logged once (no duplicate)
    await api(app, "POST", "/v1/ask", {
      agent: "ops",
      parentThreadId: boundParent.id,
      prompt: "child work",
    });
    await waitUntil(() => parsedLogs().some((l) => l.event === "app.background_reply_failed"));
    expect(
      parsedLogs().filter(
        (l) =>
          l.event === "app.background_reply_failed" || l.event === "thread.background_reply_failed",
      ),
    ).toHaveLength(1);

    // 3. Parent notice wakeup failure (non-thread_busy) logged
    const failingParent = app.store.createThread({
      agentSlug: "ops",
      title: "Failing Parent",
      source: "cli",
      harness: "mock",
    });
    app.store.bindThreadSession(failingParent.id, { nativeSessionId: "sess_parent_fail" });
    failParentOpen = true;
    await api(app, "POST", "/v1/ask", {
      agent: "ops",
      parentThreadId: failingParent.id,
      prompt: "child work 2",
    });
    await waitUntil(() =>
      parsedLogs().some(
        (l) => l.event === "thread.parent_notice_failed" && l.threadId === failingParent.id,
      ),
    );
    const wakeupLog = parsedLogs().find(
      (l) => l.event === "thread.parent_notice_failed" && l.threadId === failingParent.id,
    )!;
    expect(wakeupLog.noticeCount).toBe(1);
    expect(wakeupLog.error).toContain("parent resume exploded");

    // 4. Prompt-refresh failure after auto-compaction logged while turn still settles
    sendShouldFail = false;
    const refreshThread = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "ops",
      prompt: "turn 1",
      wait: true,
    });
    const memPath = join(app.paths.agentHome("ops"), "MEMORY.md");
    rmSync(memPath);
    mkdirSync(memPath); // force readMemory EISDIR
    triggerAutoCompactOnNextTurn = true;
    const turn2 = await api(app, "POST", "/v1/ask", {
      threadId: refreshThread.data.threadId,
      prompt: "turn 2",
      wait: true,
    });
    expect(turn2.status).toBe(200);
    expect(
      parsedLogs().some(
        (l) =>
          l.event === "thread.prompt_refresh_failed" && l.threadId === refreshThread.data.threadId,
      ),
    ).toBe(true);
    rmSync(memPath, { recursive: true, force: true });
    writeFileSync(memPath, "# v2\n", "utf8");

    // 5. Direct ThreadManager onBackgroundReply rejection is also logged
    const directLines: string[] = [];
    const directManager = new ThreadManager({
      store: app.store,
      harness,
      paths: app.paths,
      logger: createStderrLogger({ write: (line) => directLines.push(line) }),
      getApiConfig: () => ({ url: app.url, token: app.token }),
      onBackgroundReply: () => Promise.reject(new Error("direct bg callback boom")),
    });
    cleanups.push(() => directManager.shutdown());
    const directParent = app.store.createThread({
      agentSlug: "ops",
      title: "Direct Parent",
      source: "cli",
      harness: "mock",
    });
    await directManager.ask({
      agentSlug: "ops",
      parentThreadId: directParent.id,
      notifyParentThreadId: directParent.id,
      prompt: "direct child",
      async: true,
    });
    await waitUntil(() =>
      directLines.some(
        (line) =>
          (JSON.parse(line) as Record<string, unknown>).event === "thread.background_reply_failed",
      ),
    );
    const directLog = JSON.parse(directLines[0]!) as Record<string, unknown>;
    expect(directLog.threadId).toBe(directParent.id);
    expect(directLog.error).toBe("direct bg callback boom");
  });
});
