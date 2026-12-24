import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRuntimeRegistry, type Runtime, UnsupportedOptionError } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { type AnvaApp, createAnvaApp, writeRestartNotice } from "./app.ts";
import type { ChannelBridge, ChannelSendInput } from "./channels/types.ts";
import {
  createOarHarnessAdapter,
  type HarnessAdapter,
  type HarnessOpenOptions,
  type HarnessSessionCallbacks,
  type HarnessSessionHandle,
} from "./harness/oar-adapter.ts";
import { setAgentEnvVar } from "./home/env.ts";
import { AnvaStore } from "./store/db.ts";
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
    readonly listModelsCwds?: Array<string | undefined>;
    readonly rejectEfforts?: Set<string>;
    readonly delayOpenMs?: number;
    readonly delayListModelsMs?: number;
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
    listModels: async (_inst, listOpts) => {
      options.listModelsCwds?.push(listOpts?.cwd);
      if (options.delayListModelsMs) {
        await new Promise((r) => setTimeout(r, options.delayListModelsMs));
      }
      return {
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
          {
            id: "alpha-5",
            displayName: "Alpha 5",
            effortLevels: ["low", "high"],
          },
        ],
      };
    },
    session: async (installation, sessionOptions, context) => {
      if (options.delayOpenMs) {
        await new Promise((r) => setTimeout(r, options.delayOpenMs));
      }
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
        noEnv: false,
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

  it("exposes effort levels, validates and switches per-thread effort, and resets incompatible effort on model switch", async () => {
    const openedEfforts: Array<string | undefined> = [];
    const { app } = setupApp({
      openedEfforts,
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

    // 2. Agent default effort propagates to new threads
    const createdAgent = await api<{
      readonly agent: { readonly slug: string; readonly defaultEffort: string | null };
    }>(app, "POST", "/v1/agents", {
      slug: "thinker",
      name: "Thinker",
      harness: "alpha",
      effort: "high",
    });
    expect(createdAgent.status).toBe(201);
    expect(createdAgent.data.agent.defaultEffort).toBe("high");

    const turn1 = await api<{ readonly threadId: string; readonly reply: string }>(
      app,
      "POST",
      "/v1/ask",
      { agent: "thinker", prompt: "first", wait: true },
    );
    expect(turn1.status).toBe(200);
    expect(turn1.data.reply).toBe("echo:first|model=default|effort=high");

    // 3. Invalid effort on new thread fails fast without creating a thread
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

    // 4. PATCH /v1/threads/:id/effort validates and applies on resume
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
    expect(turn2.status).toBe(200);
    expect(turn2.data.reply).toBe("echo:second|model=default|effort=xhigh");

    const status = await api<{ readonly runtime: { readonly activeEffort: string | null } }>(
      app,
      "GET",
      `/v1/threads/${turn1.data.threadId}/status`,
    );
    expect(status.status).toBe(200);
    expect(status.data.runtime.activeEffort).toBe("xhigh");

    // 5. Switching to alpha-2 (max high, defaultEffort=medium) auto-resets incompatible xhigh to medium
    // so resuming the native session explicitly overrides the old xhigh level instead of retaining it.
    const switchModelReset = await api<{
      readonly thread: { readonly model: string | null; readonly effort: string | null };
    }>(app, "PATCH", `/v1/threads/${turn1.data.threadId}/model`, { model: "alpha-2" });
    expect(switchModelReset.status).toBe(200);
    expect(switchModelReset.data.thread).toMatchObject({ model: "alpha-2", effort: "medium" });

    const turn3 = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      prompt: "third",
      wait: true,
    });
    expect(turn3.data.reply).toBe("echo:third|model=alpha-2|effort=medium");

    // 5b. Resetting effort to default (null) on a resumed thread with known defaultEffort applies medium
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
    expect(resetResumed.status).toBe(200);
    expect(resetResumed.data.thread.effort).toBe("medium");

    const afterReset = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      prompt: "after-reset",
      wait: true,
    });
    expect(afterReset.data.reply).toBe("echo:after-reset|model=alpha-2|effort=medium");

    // 6. Setting compatible effort ("high") and switching back to alpha-1 preserves effort
    await api(app, "PATCH", `/v1/threads/${turn1.data.threadId}/effort`, { effort: "high" });
    const switchModelKeep = await api<{
      readonly thread: { readonly model: string | null; readonly effort: string | null };
    }>(app, "PATCH", `/v1/threads/${turn1.data.threadId}/model`, { model: "alpha-1" });
    expect(switchModelKeep.status).toBe(200);
    expect(switchModelKeep.data.thread).toMatchObject({ model: "alpha-1", effort: "high" });

    // 7. Combined model + effort override via POST /v1/ask validates effort against the new model
    const combined = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId: turn1.data.threadId,
      model: "alpha-2",
      effort: "low",
      prompt: "fourth",
      wait: true,
    });
    expect(combined.status).toBe(200);
    expect(combined.data.reply).toBe("echo:fourth|model=alpha-2|effort=low");

    // 7b. Model with effortUnavailableReason preserves effort on switch and allows effort pass-through
    const switchUnknown = await api<{
      readonly thread: { readonly model: string | null; readonly effort: string | null };
    }>(app, "PATCH", `/v1/threads/${turn1.data.threadId}/model`, { model: "alpha-4" });
    expect(switchUnknown.status).toBe(200);
    expect(switchUnknown.data.thread).toMatchObject({ model: "alpha-4", effort: "low" });

    const setOnUnknown = await api<{ readonly thread: { readonly effort: string | null } }>(
      app,
      "PATCH",
      `/v1/threads/${turn1.data.threadId}/effort`,
      { effort: "high" },
    );
    expect(setOnUnknown.status).toBe(200);
    expect(setOnUnknown.data.thread.effort).toBe("high");

    // 8. Model without effortLevels (and no effortUnavailableReason) clears effort and rejects changes
    const switchNoEffort = await api<{
      readonly thread: { readonly model: string | null; readonly effort: string | null };
    }>(app, "PATCH", `/v1/threads/${turn1.data.threadId}/model`, { model: "alpha-3" });
    expect(switchNoEffort.status).toBe(200);
    expect(switchNoEffort.data.thread).toMatchObject({ model: "alpha-3", effort: null });

    const unsupportedEffort = await api<{ readonly error: string }>(
      app,
      "PATCH",
      `/v1/threads/${turn1.data.threadId}/effort`,
      { effort: "low" },
    );
    expect(unsupportedEffort.status).toBe(400);
    expect(unsupportedEffort.data.error).toBe("effort_not_supported");

    // 9. Changing agent harness without explicit effort clears stale defaultEffort
    const switchedHarness = await api<{
      readonly agent: { readonly defaultHarness: string; readonly defaultEffort: string | null };
    }>(app, "PATCH", "/v1/agents/thinker", { harness: "beta" });
    expect(switchedHarness.status).toBe(200);
    expect(switchedHarness.data.agent).toMatchObject({
      defaultHarness: "beta",
      defaultEffort: null,
    });
  });

  it("serializes concurrent effort/model switches with session open, surfaces OAR option refusals cleanly, passes agent cwd to model listing, and migrates v5 DBs", async () => {
    const openedEfforts: Array<string | undefined> = [];
    const listModelsCwds: Array<string | undefined> = [];
    const rejectEfforts = new Set<string>();
    const { app } = setupApp({
      openedEfforts,
      listModelsCwds,
      rejectEfforts,
      delayOpenMs: 40,
      delayListModelsMs: 30,
      onTurn: (turn) => {
        const effort = openedEfforts.at(-1) ?? "default";
        turn.say(`echo:${turn.input}|model=${turn.options.model ?? "default"}|effort=${effort}`);
      },
    });
    await app.start();

    await api(app, "POST", "/v1/agents", { slug: "coder", name: "Coder", harness: "alpha" });

    // 1. GET /v1/harnesses/:id/models?agent=<slug> passes agentHome as cwd
    const modelsWithAgent = await api<{ readonly kind: string }>(
      app,
      "GET",
      "/v1/harnesses/alpha/models?agent=coder",
    );
    expect(modelsWithAgent.status).toBe(200);
    expect(listModelsCwds.at(-1)).toBe(app.paths.agentHome("coder"));

    // 2. Concurrent switchModel + switchEffort cannot produce an incompatible (alpha-2, xhigh) pair
    const created = await api<{ readonly threadId: string }>(app, "POST", "/v1/ask", {
      agent: "coder",
      prompt: "seed",
      wait: true,
    });
    const threadId = created.data.threadId;

    const [modelSwitch, effortSwitch] = await Promise.all([
      api<{ readonly thread?: { readonly model: string | null }; readonly error?: string }>(
        app,
        "PATCH",
        `/v1/threads/${threadId}/model`,
        { model: "alpha-2" },
      ),
      api<{ readonly thread?: { readonly effort: string | null }; readonly error?: string }>(
        app,
        "PATCH",
        `/v1/threads/${threadId}/effort`,
        { effort: "xhigh" },
      ),
    ]);
    expect(modelSwitch.status).toBe(200);
    expect(effortSwitch.status).toBe(400);
    expect(effortSwitch.data.error).toBe("effort_not_supported");
    expect(app.store.getThread(threadId)).toMatchObject({ model: "alpha-2", effort: null });

    // 3. Concurrent switchEffort while a cold thread is opening applies to the resumed turn cleanly
    await app.threads.switchModel(threadId, "alpha-1"); // disposes active session so thread is cold
    const [askDuringRace, switchDuringRace] = await Promise.all([
      api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
        threadId,
        prompt: "race-turn",
        wait: true,
      }),
      api<{ readonly thread: { readonly effort: string | null } }>(
        app,
        "PATCH",
        `/v1/threads/${threadId}/effort`,
        { effort: "high" },
      ),
    ]);
    expect(askDuringRace.status).toBe(200);
    expect(switchDuringRace.status === 200 || switchDuringRace.status === 409).toBe(true);
    if (switchDuringRace.status === 200) {
      const follow = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
        threadId,
        prompt: "post-race",
        wait: true,
      });
      expect(follow.data.reply).toBe("echo:post-race|model=alpha-1|effort=high");
    }

    // 4. OAR UnsupportedOptionError on effort during resume surfaces effort_not_supported (400),
    // not session_resume_failed (409), and resetting effort recovers the same thread.
    await api(app, "PATCH", `/v1/threads/${threadId}/effort`, { effort: "xhigh" });
    rejectEfforts.add("xhigh");
    const refused = await api<{ readonly error: string; readonly next: string }>(
      app,
      "POST",
      "/v1/ask",
      { threadId, prompt: "try-refused", wait: true },
    );
    expect(refused.status).toBe(400);
    expect(refused.data.error).toBe("effort_not_supported");
    expect(refused.data.next).toContain("/effort");

    rejectEfforts.delete("xhigh");
    await api(app, "PATCH", `/v1/threads/${threadId}/effort`, { effort: "low" });
    const recovered = await api<{ readonly reply: string }>(app, "POST", "/v1/ask", {
      threadId,
      prompt: "recovered",
      wait: true,
    });
    expect(recovered.status).toBe(200);
    expect(recovered.data.reply).toBe("echo:recovered|model=alpha-1|effort=low");

    // 5. v5 -> v6 migration preserves existing agent, thread, and automation rows with null effort columns
    const migDir = mkdtempSync(join(tmpdir(), "anva-mig-v5-"));
    cleanups.push(() => {
      rmSync(migDir, { recursive: true, force: true });
      return Promise.resolve();
    });
    const dbPath = join(migDir, "anva.db");
    const raw = new DatabaseSync(dbPath);
    raw.exec(SCHEMA_MIGRATIONS_SQL);
    for (const m of MIGRATIONS.filter((x) => x.version <= 5)) {
      raw.exec(m.sql);
      raw
        .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(m.version, 1000);
    }
    raw
      .prepare(
        "INSERT INTO agents (slug, name, default_harness, default_model, created_at, updated_at) VALUES ('legacy', 'Legacy', 'alpha', 'alpha-1', 1000, 1000)",
      )
      .run();
    raw
      .prepare(
        "INSERT INTO threads (id, agent_slug, title, source, harness, model, native_session_id, last_activity_at, created_at, updated_at) VALUES ('th_legacy', 'legacy', 'Old', 'cli', 'alpha', 'alpha-1', 'sess_old', 1000, 1000, 1000)",
      )
      .run();
    raw
      .prepare(
        "INSERT INTO automations (id, agent_slug, name, enabled, trigger_type, cron_expr, timezone, prompt, created_at, updated_at) VALUES ('au_legacy', 'legacy', 'Old Auto', 1, 'cron', '0 9 * * *', 'UTC', 'hi', 1000, 1000)",
      )
      .run();
    raw.close();

    const migrated = new AnvaStore(dbPath);
    try {
      expect(migrated.getAgent("legacy")).toMatchObject({
        slug: "legacy",
        defaultModel: "alpha-1",
        defaultEffort: null,
      });
      expect(migrated.getThread("th_legacy")).toMatchObject({
        id: "th_legacy",
        model: "alpha-1",
        effort: null,
      });
      expect(migrated.getAutomation("au_legacy")).toMatchObject({
        id: "au_legacy",
        effortOverride: null,
      });
    } finally {
      migrated.close();
    }
  });
});
