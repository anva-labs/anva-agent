import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  AnvaStore,
  type AnvaApp,
  type AnvaLogger,
  type AutomationRecord,
  type AutomationRunRecord,
  type ChannelBridge,
  type ChannelSendInput,
  createAnvaApp,
  createStderrLogger,
  type HarnessAdapter,
  type HarnessOpenOptions,
  type HarnessSessionCallbacks,
  type HarnessSessionHandle,
  resolveAnvaPaths,
  setAgentEnvVar,
} from "../index.ts";

function createTestApp(options: {
  readonly home?: string;
  readonly pollMs?: number;
  readonly sent?: ChannelSendInput[];
  readonly llmCalls?: Array<{ readonly prompt: string }>;
  readonly replyMode?: "normal" | "no_reply" | "slow" | "fail_ask";
  readonly beforeReply?: () => Promise<void>;
  readonly onSend?: (input: ChannelSendInput) => Promise<void>;
  readonly logger?: AnvaLogger;
}): { readonly app: AnvaApp; readonly home: string } {
  const home = options.home ?? mkdtempSync(join(tmpdir(), "anva-auto-test-"));
  let seq = 0;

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
    open: (openOpts: HarnessOpenOptions, callbacks: HarnessSessionCallbacks) => {
      seq += 1;
      const handle: HarnessSessionHandle = {
        id: openOpts.resume ?? `sess_${seq}`,
        supportsImages: false,
        deliver: (text: string) => {
          options.llmCalls?.push({ prompt: text });
          if (options.replyMode === "fail_ask") {
            return Promise.reject(new Error("agent turn boom"));
          }
          if (options.replyMode === "slow") {
            setTimeout(() => {
              callbacks.onTextDelta("slow-done");
              callbacks.onTurnEnded({ kind: "completed" });
            }, 120);
            return Promise.resolve("prompted");
          }
          const reply = () => {
            if (options.replyMode === "no_reply") {
              callbacks.onTextDelta("Reading transcripts.");
              callbacks.onToolCallStarted?.("read");
              callbacks.onTextDelta("Checking memory.");
              callbacks.onToolCallStarted?.("bash");
              callbacks.onTextDelta("NO_");
              callbacks.onTextDelta("REPLY");
            } else {
              callbacks.onTextDelta(`agent-saw:${text}`);
            }
            callbacks.onTurnEnded({ kind: "completed" });
          };
          if (options.beforeReply) {
            return options.beforeReply().then<"prompted">(() => {
              reply();
              return "prompted";
            });
          }
          queueMicrotask(reply);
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

  const app = createAnvaApp({
    home,
    port: 0,
    automationPollMs: options.pollMs ?? 60_000,
    harness,
    logger: options.logger,
    channels: ({ store }): ChannelBridge => ({
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      listConnections: () => [],
      connect: () => Promise.reject(new Error("unused")),
      disconnect: () => Promise.resolve(),
      send: async (input) => {
        options.sent?.push(input);
        await options.onSend?.(input);
        return {
          connectionId: store.listChannelConnections(input.agentSlug)[0]?.id ?? "ch_1",
          externalChatId: "42",
          externalThreadId: "",
          messageIds: ["m1"],
        };
      },
    }),
  });

  return { app, home };
}

async function api<T>(app: AnvaApp, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${app.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${app.token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = (await res.json()) as T;
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  return data;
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

async function createPausedRunApp(onSend?: (input: ChannelSendInput) => Promise<void>) {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const sent: ChannelSendInput[] = [];
  const { app, home } = createTestApp({
    sent,
    onSend,
    beforeReply: () => {
      started.resolve();
      return resume.promise;
    },
  });
  await app.start();
  cleanups.push(async () => {
    resume.resolve();
    try {
      await app.stop();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });
  return { app, sent, started: started.promise, resume: resume.resolve };
}

describe("Phase 3 Script-first Automation", () => {
  it("supports preflight 0-token skip, context wakeup + ANVA_LAST_RUN_AT, and channel delivery", async () => {
    const llmCalls: Array<{ readonly prompt: string }> = [];
    const sent: ChannelSendInput[] = [];
    const { app, home } = createTestApp({ llmCalls, sent });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });

    // Skip when script emits {"runAgent": false} -> zero LLM invocations
    const skipAuto = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Preflight Skip",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        scriptCommand: `node -e 'console.log(JSON.stringify({ runAgent: false }))'`,
        prompt: "Summarize alerts",
        deliverTarget: "42",
      },
    );
    const skipRes = await api<{ readonly run: AutomationRunRecord }>(
      app,
      "POST",
      `/v1/automations/${skipAuto.automation.id}/test`,
    );
    expect(skipRes.run.status).toBe("skipped");
    expect(llmCalls).toHaveLength(0);
    expect(sent).toHaveLength(0);

    // Second run passes context and receives ANVA_LAST_RUN_AT from first completed run
    await api(app, "PATCH", `/v1/automations/${skipAuto.automation.id}`, {
      scriptCommand: `node -e 'console.log(JSON.stringify({ runAgent: true, context: { last: process.env.ANVA_LAST_RUN_AT } }))'`,
    });
    const wakeRes = await api<{ readonly run: AutomationRunRecord }>(
      app,
      "POST",
      `/v1/automations/${skipAuto.automation.id}/test`,
    );
    expect(wakeRes.run.status).toBe("succeeded");
    expect(wakeRes.run.threadId).toMatch(/^th_/);
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0]?.prompt).toContain("NO_REPLY");
    expect(llmCalls[0]?.prompt).toContain('"last":');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.target).toBe("42");
  });

  it("stays silent when the final reply is NO_REPLY after tool progress and delivers pure-script stdout", async () => {
    const sent: ChannelSendInput[] = [];
    const { app, home } = createTestApp({ sent, replyMode: "no_reply" });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });

    // Prompt-only job with tool progress and a final NO_REPLY does not push a notification.
    const silent = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Silent Check",
        triggerType: "cron",
        cronExpr: "*/5 * * * *",
        prompt: "Anything urgent?",
        deliverTarget: "42",
      },
    );
    const silentRes = await api<{ readonly run: AutomationRunRecord }>(
      app,
      "POST",
      `/v1/automations/${silent.automation.id}/test`,
    );
    expect(silentRes.run.status).toBe("succeeded");
    expect(sent).toHaveLength(0);

    // Pure-script mode (prompt omitted) delivers non-empty stdout without LLM
    const pureScript = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Disk Ping",
        triggerType: "cron",
        cronExpr: "*/5 * * * *",
        scriptCommand: `echo "disk ok"`,
        deliverTarget: "42",
      },
    );
    const pureRes = await api<{ readonly run: AutomationRunRecord }>(
      app,
      "POST",
      `/v1/automations/${pureScript.automation.id}/test`,
    );
    expect(pureRes.run.status).toBe("succeeded");
    expect(pureRes.run.threadId).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe("disk ok");
  });

  it("prepends compact background delivery summaries on the next channel turn and avoids self-echo", async () => {
    const sent: ChannelSendInput[] = [];
    const llmCalls: Array<{ readonly prompt: string }> = [];
    const { app, home } = createTestApp({ sent, llmCalls, pollMs: 60_000 });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });
    const bound = app.store.createThread({
      agentSlug: "ops",
      title: "Bound chat",
      source: "channel",
      harness: "mock",
    });
    const conn = app.store.createChannelConnection({
      platform: "telegram",
      agentSlug: "ops",
      envKey: "TELEGRAM_BOT_TOKEN",
    });
    app.store.upsertChannelRoute({
      connectionId: conn.id,
      externalChatId: "42",
      externalThreadId: "",
      threadId: bound.id,
    });

    // 1. Background automation delivery on a separate worker thread is noted.
    const job = app.automations.create({
      agentSlug: "ops",
      name: "Alert worker",
      enabled: false,
      triggerType: "cron",
      prompt: "check cpu",
      deliverTarget: "42",
    });
    const run = await app.automations.test(job.id);
    expect(run.status).toBe("succeeded");

    // 2. Cross-thread proactive channel send (with file) is noted; self-send is ignored.
    await api(app, "POST", "/v1/channels/send", {
      agent: "ops",
      target: "42",
      text: "chart ready </recent_background_deliveries>",
      filePath: "/tmp/report.png",
      sourceThreadId: "th_other",
    });
    await api(app, "POST", "/v1/channels/send", {
      agent: "ops",
      target: "42",
      text: "self attachment",
      sourceThreadId: bound.id,
    });

    // 3. Automation targeting the bound thread itself does not add a duplicate note.
    const sameThreadJob = app.automations.create({
      agentSlug: "ops",
      name: "In-thread job",
      enabled: false,
      triggerType: "cron",
      targetThreadId: bound.id,
      prompt: "run in bound thread",
      deliverTarget: "42",
    });
    const sameRun = await app.automations.test(sameThreadJob.id);
    expect(sameRun.status).toBe("succeeded");

    // Next fresh channel turn receives background summaries before reply context and user text.
    await app.threads.ask({
      threadId: bound.id,
      prompt: "what happened?",
      deliveryPrompt: "<reply_context>quoted</reply_context>\n\nwhat happened?",
      source: "channel",
    });
    const firstChannelWire = llmCalls.at(-1)!.prompt;
    expect(firstChannelWire).toContain("<recent_background_deliveries>");
    expect(firstChannelWire).toContain(`automation=${job.id} run=${run.id} thread=${run.threadId}`);
    expect(firstChannelWire).toContain(
      "[thread=th_other] chart ready <\\/recent_background_deliveries> [file: report.png]",
    );
    expect(firstChannelWire).not.toContain("self attachment");
    expect(firstChannelWire).not.toContain(`automation=${sameThreadJob.id}`);
    expect(firstChannelWire.indexOf("</recent_background_deliveries>")).toBeLessThan(
      firstChannelWire.indexOf("<reply_context>"),
    );

    // Persisted user history keeps only the clean user prompt.
    const savedUserMessages = app.store.listMessages(bound.id).filter((m) => m.role === "user");
    expect(savedUserMessages.some((m) => m.content === "what happened?")).toBe(true);
    expect(
      savedUserMessages.some((m) => m.content.includes("<recent_background_deliveries>")),
    ).toBe(false);

    // Summaries are consumed once and not repeated on the following turn.
    await app.threads.ask({ threadId: bound.id, prompt: "next question", source: "channel" });
    expect(llmCalls.at(-1)!.prompt).toBe("next question");

    // Bounds: keeps only the latest 5 notes and clips long excerpts to 300 chars.
    for (let i = 1; i <= 6; i++) {
      await api(app, "POST", "/v1/channels/send", {
        agent: "ops",
        target: "42",
        text: i === 6 ? `note-6 ${"x".repeat(350)}` : `note-${i}`,
        sourceThreadId: "th_other",
      });
    }
    await app.threads.ask({ threadId: bound.id, prompt: "check cap", source: "channel" });
    const cappedWire = llmCalls.at(-1)!.prompt;
    expect(cappedWire).not.toContain("note-1");
    expect(cappedWire).toContain("note-2");
    expect(cappedWire).toContain("note-6 ");
    expect(cappedWire).toContain("...");
    expect(cappedWire).not.toContain("x".repeat(320));
  });

  it("enforces skip concurrency on active runs and auto-disables once triggers", async () => {
    const { app, home } = createTestApp({ replyMode: "slow", pollMs: 60_000 });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });

    // Create due once automation
    const onceCreated = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "One Shot",
        triggerType: "once",
        runAt: Date.now() - 1000,
        prompt: "run once",
      },
    );
    await app.automations.tick();
    await vi.waitFor(
      () => {
        const afterOnce = app.store.getAutomation(onceCreated.automation.id)!;
        expect(afterOnce.enabled).toBe(false);
        expect(afterOnce.nextRunAt).toBeNull();
        expect(app.store.listAutomationRuns(afterOnce.id)[0]?.status).toBe("succeeded");
      },
      { timeout: 2000 },
    );

    // Overlap check: due cron automation with an in-flight run skips cleanly
    const overlap = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Overlap Job",
        triggerType: "cron",
        cronExpr: "* * * * *",
        prompt: "slow job",
      },
    );
    app.store.updateAutomation(overlap.automation.id, { nextRunAt: Date.now() - 500 });
    await app.automations.tick();
    app.store.updateAutomation(overlap.automation.id, { nextRunAt: Date.now() - 100 });
    await app.automations.tick();
    await vi.waitFor(
      () => {
        const runs = app.store.listAutomationRuns(overlap.automation.id);
        expect(runs.some((r) => r.status === "skipped")).toBe(true);
        expect(runs.some((r) => r.status === "succeeded")).toBe(true);
      },
      { timeout: 2000 },
    );
  });

  it.each([
    { delivery: "succeeds", rejectDelivery: false },
    { delivery: "rejects", rejectDelivery: true },
  ])(
    "keeps scheduling after in-flight deletion when delivery $delivery",
    async ({ rejectDelivery }) => {
      const { app, sent, started, resume } = await createPausedRunApp(async (input) => {
        if (rejectDelivery && input.target === "42") {
          throw new Error("Channel delivery failed");
        }
      });
      const schedule = {
        agent: "ops",
        triggerType: "once",
        runAt: Date.now() - 1000,
      };
      const { automation } = await api<{ readonly automation: AutomationRecord }>(
        app,
        "POST",
        "/v1/automations",
        { ...schedule, name: "Deleted Run", prompt: "finish after deletion", deliverTarget: "42" },
      );
      await app.automations.tick();
      await started;
      await api(app, "DELETE", `/v1/automations/${automation.id}`);
      resume();

      const { automation: later } = await api<{ readonly automation: AutomationRecord }>(
        app,
        "POST",
        "/v1/automations",
        { ...schedule, name: "Later Run", prompt: "run after deletion", deliverTarget: "43" },
      );
      await app.automations.tick();
      await expect
        .poll(async () => {
          const { runs } = await api<{ readonly runs: AutomationRunRecord[] }>(
            app,
            "GET",
            `/v1/automations/${later.id}/runs`,
          );
          return runs[0]?.status;
        })
        .toBe("succeeded");
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: "42",
            text: expect.stringContaining("finish after deletion"),
          }),
          expect.objectContaining({
            target: "43",
            text: expect.stringContaining("run after deletion"),
          }),
        ]),
      );
      expect(sent).toHaveLength(2);
    },
  );

  it("returns 404 after an in-flight manual test is deleted and still delivers its reply", async () => {
    const sent: ChannelSendInput[] = [];
    const { app, home } = createTestApp({ sent });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });
    await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });

    const agentHome = join(home, "agents", "ops");
    const startedPath = join(agentHome, "delete-script-started");
    const releasePath = join(agentHome, "delete-script-release");
    const { automation } = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Deleted Manual Test",
        triggerType: "once",
        enabled: false,
        scriptCommand: `touch delete-script-started; while [ ! -f delete-script-release ]; do sleep 0.02; done; printf '%s' '{"runAgent":true,"context":{"stage":"preflight"}}'`,
        prompt: "finish manual test",
        deliverTarget: "42",
      },
    );
    const testResponse = fetch(`${app.url}/v1/automations/${automation.id}/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${app.token}` },
    });
    await expect.poll(() => existsSync(startedPath)).toBe(true);
    await api(app, "DELETE", `/v1/automations/${automation.id}`);
    writeFileSync(releasePath, "release");

    const response = await testResponse;
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "automation_run_not_found" });
    expect(sent).toEqual([
      expect.objectContaining({
        target: "42",
        text: expect.stringContaining('"stage": "preflight"'),
      }),
    ]);
  });

  it("kills timed-out script process groups and recovers stale runs + enforces schema guard", async () => {
    const { app, home } = createTestApp({});
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });
    const timed = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Hang Script",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        scriptCommand: `sleep 10`,
        scriptTimeoutMs: 150,
      },
    );
    const timedRes = await api<{ readonly run: AutomationRunRecord }>(
      app,
      "POST",
      `/v1/automations/${timed.automation.id}/test`,
    );
    expect(timedRes.run.status).toBe("timed_out");

    // Simulate zombie running_script left over from a crash -> start() recovers it
    const stale = app.store.createAutomationRun({
      automationId: timed.automation.id,
      agentSlug: "ops",
      status: "running_script",
    });
    await app.stop();

    const restarted = createTestApp({ home });
    await restarted.app.start();
    expect(restarted.app.store.getAutomationRun(stale.id)?.status).toBe("failed");
    await restarted.app.stop();

    // Opening a DB whose schema_migrations version is higher than current code fails fast
    const dbPath = resolveAnvaPaths(home).db;
    const raw = new DatabaseSync(dbPath);
    raw.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(999, 1);
    raw.close();

    expect(() => new AnvaStore(dbPath)).toThrow(/newer/i);
  });

  it("validates preflight contracts via preflightOnly without running the agent or advancing cursor", async () => {
    const llmCalls: Array<{ readonly prompt: string }> = [];
    const sent: ChannelSendInput[] = [];
    const { app, home } = createTestApp({ llmCalls, sent });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });

    // Valid preflight JSON with runAgent: true -> succeeds without invoking LLM or advancing cursor
    const valid = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Preflight Check",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        scriptCommand: `node -e 'console.log(JSON.stringify({ runAgent: true, context: { ok: 1 } }))'`,
        prompt: "Do work",
        deliverTarget: "42",
      },
    );
    const okRun = await api<{ readonly run: AutomationRunRecord }>(
      app,
      "POST",
      `/v1/automations/${valid.automation.id}/test`,
      { preflightOnly: true },
    );
    expect(okRun.run.status).toBe("succeeded");
    expect(okRun.run.threadId).toBeNull();
    expect(okRun.run.scriptExitCode).toBe(0);
    expect(llmCalls).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(app.store.getAutomation(valid.automation.id)?.lastCursorAt).toBeNull();

    // Invalid preflight JSON -> fails with contract example and keeps scriptExitCode/stdout
    await api(app, "PATCH", `/v1/automations/${valid.automation.id}`, {
      scriptCommand: `echo "plain text"`,
    });
    const badRun = await api<{ readonly run: AutomationRunRecord }>(
      app,
      "POST",
      `/v1/automations/${valid.automation.id}/test`,
      { preflightOnly: true },
    );
    expect(badRun.run.status).toBe("failed");
    expect(badRun.run.scriptExitCode).toBe(0);
    expect(badRun.run.error).toContain('{"runAgent": true, "context": "..."}');
    expect(llmCalls).toHaveLength(0);

    // Prompt-only automation rejects preflightOnly with 400
    const promptOnly = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Prompt Only",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        prompt: "Hello",
      },
    );
    const badRes = await fetch(`${app.url}/v1/automations/${promptOnly.automation.id}/test`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${app.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ preflightOnly: true }),
    });
    expect(badRes.status).toBe(400);
  });

  it("logs script failures, timeouts, invalid preflight, delivery failures, run failures, and tick errors without leaking secrets", async () => {
    const lines: string[] = [];
    const logger = createStderrLogger({ write: (line) => lines.push(line) });
    const parsedLogs = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

    let failDelivery = false;
    const { app, home } = createTestApp({
      logger,
      onSend: () => {
        if (failDelivery) {
          return Promise.reject(
            new Error("deliver failed https://api.telegram.org/bot555:TOPSECRET/sendRichMessage"),
          );
        }
        return Promise.resolve();
      },
    });
    await app.start();
    cleanups.push(async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    });

    await api(app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });
    setAgentEnvVar(app.paths.agentEnv("ops"), "MY_SECRET_KEY", "super-secret-env-value");

    // 1. Non-zero script exit logs automation.script_failed without dumping env/stderr secrets
    const scriptFail = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Exit Fail",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        scriptCommand: `node -e 'console.error(process.env.MY_SECRET_KEY); process.exit(5)'`,
      },
    );
    await api(app, "POST", `/v1/automations/${scriptFail.automation.id}/test`);
    const exitLog = parsedLogs().find((l) => l.event === "automation.script_failed");
    expect(exitLog).toMatchObject({
      automationId: scriptFail.automation.id,
      agentSlug: "ops",
      exitCode: 5,
    });
    expect(lines.join("\n")).not.toContain("super-secret-env-value");

    // 2. Script timeout logs automation.script_timed_out
    const scriptTimeout = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Timeout Fail",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        scriptCommand: `node -e 'setTimeout(() => {}, 5000)'`,
        scriptTimeoutMs: 120,
      },
    );
    await api(app, "POST", `/v1/automations/${scriptTimeout.automation.id}/test`);
    expect(parsedLogs().some((l) => l.event === "automation.script_timed_out")).toBe(true);

    // 3. Invalid preflight JSON logs automation.preflight_invalid
    const badPreflight = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Bad Preflight",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        scriptCommand: `echo "not-json"`,
        prompt: "Check",
      },
    );
    await api(app, "POST", `/v1/automations/${badPreflight.automation.id}/test`);
    expect(parsedLogs().some((l) => l.event === "automation.preflight_invalid")).toBe(true);

    // 4. Delivery failure logs automation.delivery_failed once with redacted token
    failDelivery = true;
    const badDelivery = await api<{ readonly automation: AutomationRecord }>(
      app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Bad Delivery",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        scriptCommand: `echo "report body"`,
        deliverTarget: "42",
      },
    );
    await api(app, "POST", `/v1/automations/${badDelivery.automation.id}/test`);
    const deliveryLogs = parsedLogs().filter((l) => l.event === "automation.delivery_failed");
    expect(deliveryLogs).toHaveLength(1);
    expect(deliveryLogs[0]).toMatchObject({
      automationId: badDelivery.automation.id,
      deliverTarget: "42",
      error: "deliver failed https://api.telegram.org/bot[REDACTED]/sendRichMessage",
    });
    expect(parsedLogs().filter((l) => l.event === "automation.run_failed")).toHaveLength(0);

    // 5. tick() errors are caught and logged instead of rejecting unhandled
    const listDueSpy = vi.spyOn(app.store, "listDueAutomations").mockImplementationOnce(() => {
      throw new Error("sqlite busy during tick");
    });
    await expect(app.automations.tick()).resolves.toBeUndefined();
    listDueSpy.mockRestore();
    expect(
      parsedLogs().some(
        (l) => l.event === "automation.tick_failed" && l.error === "sqlite busy during tick",
      ),
    ).toBe(true);

    // 6. Agent execution failure logs automation.run_failed
    const failLines: string[] = [];
    const failApp = createTestApp({
      replyMode: "fail_ask",
      logger: createStderrLogger({ write: (line) => failLines.push(line) }),
    });
    await failApp.app.start();
    cleanups.push(async () => {
      await failApp.app.stop();
      rmSync(failApp.home, { recursive: true, force: true });
    });
    await api(failApp.app, "POST", "/v1/agents", { slug: "ops", name: "Ops", harness: "mock" });
    const badRun = await api<{ readonly automation: AutomationRecord }>(
      failApp.app,
      "POST",
      "/v1/automations",
      {
        agent: "ops",
        name: "Agent Boom",
        triggerType: "cron",
        cronExpr: "0 9 * * *",
        prompt: "Trigger boom",
      },
    );
    await api(failApp.app, "POST", `/v1/automations/${badRun.automation.id}/test`);
    expect(failLines).toHaveLength(1);
    const runFailLog = JSON.parse(failLines[0]!) as Record<string, unknown>;
    expect(runFailLog.event).toBe("automation.run_failed");
    expect(runFailLog.automationId).toBe(badRun.automation.id);
    expect(runFailLog.error).toBe("agent turn boom");
  });
});
