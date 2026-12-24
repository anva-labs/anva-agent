import { createRuntimeRegistry, type Event, type Runtime, type Session } from "@botiverse/oar";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { describe, expect, it } from "vite-plus/test";
import { AnvaError } from "../errors.ts";
import {
  createOarHarnessAdapter,
  formatRemainingPercent,
  normalizeUsageWindowLabel,
} from "./oar-adapter.ts";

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

describe("createOarHarnessAdapter", () => {
  it("rejects harnesses that refuse custom environment variables", async () => {
    const base = scriptedRuntime({
      id: "remote-only",
      brand: { name: "RemoteOnly", icon: null },
      turn: async (turn) => {
        turn.say("ok");
      },
    });
    const noEnvRuntime: Runtime = {
      ...base,
      refusedSessionOptions: {
        ...base.refusedSessionOptions,
        env: "remote runtime cannot accept host environment variables",
      },
    };
    const adapter = createOarHarnessAdapter(createRuntimeRegistry([noEnvRuntime]));

    expect(adapter.refusesEnv("remote-only")).toBe(true);
    await expect(
      adapter.open(
        {
          harness: "remote-only",
          cwd: "/tmp",
          appendSystemPrompt: "hello",
          env: { ANVA_TOKEN: "secret" },
        },
        {
          onTextDelta: () => {},
          onTurnEnded: () => {},
          onExited: () => {},
        },
      ),
    ).rejects.toMatchObject({
      code: "harness_unsupported",
      status: 400,
    } satisfies Partial<AnvaError>);
  });

  it("maps resumeAppendBehavior and omits appendSystemPrompt on grok/factory resume", async () => {
    const seenAppend: Array<{
      readonly id: string;
      readonly resume?: string;
      readonly append?: string;
    }> = [];
    const makeRt = (id: string, provided?: "immediate" | "next_compaction"): Runtime => {
      const base = scriptedRuntime({
        id,
        brand: { name: id, icon: null },
        turn: async (turn) => {
          turn.say("ok");
        },
      });
      return {
        ...base,
        ...(provided
          ? {
              resumedSessionOptions: {
                appendSystemPrompt: {
                  provided,
                  omitted: provided === "next_compaction" ? "saved_until_compaction" : "default",
                },
              },
            }
          : {}),
        session: async (installation, options) => {
          seenAppend.push({
            id,
            resume: options.resume,
            append: options.appendSystemPrompt,
          });
          return base.session(installation, options);
        },
      };
    };

    const adapter = createOarHarnessAdapter(
      createRuntimeRegistry([
        makeRt("pi", "immediate"),
        makeRt("codex", "next_compaction"),
        makeRt("grok"),
        makeRt("factory"),
      ]),
    );

    expect(adapter.resumeAppendBehavior?.("pi")).toBe("immediate");
    expect(adapter.resumeAppendBehavior?.("codex")).toBe("next_compaction");
    expect(adapter.resumeAppendBehavior?.("grok")).toBe("omit");
    expect(adapter.resumeAppendBehavior?.("factory")).toBe("omit");

    const callbacks = { onTextDelta: () => {}, onTurnEnded: () => {}, onExited: () => {} };
    const grokNew = await adapter.open(
      { harness: "grok", cwd: "/tmp", appendSystemPrompt: "snap-1", env: {} },
      callbacks,
    );
    await grokNew.dispose();
    const grokResumed = await adapter.open(
      { harness: "grok", cwd: "/tmp", resume: grokNew.id, appendSystemPrompt: "snap-1", env: {} },
      callbacks,
    );
    await grokResumed.dispose();

    expect(seenAppend).toEqual([
      { id: "grok", resume: undefined, append: "snap-1" },
      { id: "grok", resume: grokNew.id, append: undefined },
    ]);
  });

  it("forwards root compaction_ended events and ignores subagent compactions", async () => {
    const base = scriptedRuntime({
      id: "pi-compact",
      brand: { name: "PiCompact", icon: null },
      turn: async (turn) => {
        turn.say("ok");
      },
    });
    let emitEvent: ((event: Event) => void) | undefined;
    const rt: Runtime = {
      ...base,
      session: async (installation, options) => {
        const inner = await base.session(installation, options);
        const wrapped: Session = {
          ...inner,
          events: (listener) => {
            emitEvent = listener;
            return inner.events(listener);
          },
        };
        return wrapped;
      },
    };
    const adapter = createOarHarnessAdapter(createRuntimeRegistry([rt]));
    const outcomes: string[] = [];
    const handle = await adapter.open(
      { harness: "pi-compact", cwd: "/tmp", appendSystemPrompt: "snap", env: {} },
      {
        onTextDelta: () => {},
        onCompactionEnded: (outcome) => outcomes.push(outcome),
        onTurnEnded: () => {},
        onExited: () => {},
      },
    );

    emitEvent?.({
      kind: "compaction_ended",
      outcome: "completed",
      sessionId: handle.id,
      seq: 1,
      receivedAt: Date.now(),
      agentPath: ["subagent-1"],
      spanId: "span-sub",
    } as unknown as Event);
    expect(outcomes).toEqual([]);

    emitEvent?.({
      kind: "compaction_ended",
      outcome: "completed",
      sessionId: handle.id,
      seq: 2,
      receivedAt: Date.now(),
      agentPath: [],
      spanId: "span-root",
    } as unknown as Event);
    expect(outcomes).toEqual(["completed"]);
    await handle.dispose();
  });
});
