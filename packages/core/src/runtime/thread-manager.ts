import { randomUUID } from "node:crypto";
import { AnvaError } from "../errors.ts";
import type {
  HarnessAdapter,
  HarnessCompactResult,
  HarnessCompactionOutcome,
  HarnessContextUsage,
  HarnessDeliverLanded,
  HarnessDeliverWhen,
  HarnessInputImage,
  HarnessModel,
  HarnessModelList,
  HarnessSessionHandle,
  HarnessTurnEnd,
} from "../harness/oar-adapter.ts";
import { readMemory, readPersona } from "../home/agent-home.ts";
import { loadAgentEnv } from "../home/env.ts";
import type { AnvaPaths } from "../paths.ts";
import {
  type BackgroundDeliveryNote,
  buildSystemPromptSnapshot,
  type ChildCompletionNoticeSummary,
  formatChildNotificationsPrompt,
  formatRecentBackgroundDeliveries,
  hashPromptSnapshot,
  isSilentReply,
  NO_REPLY_SENTINEL,
  wrapInlineSystemContext,
} from "../prompts.ts";
import type { AnvaStore, ThreadRecord, ThreadSource, ThreadStatus } from "../store/db.ts";

interface TurnWaiter {
  resolve(result: AskResult): void;
  reject(error: Error): void;
  onToolCall?: (toolName: string) => void;
  onTextSegment?: (text: string) => void;
  steered: boolean;
}

interface QueuedTurnEntry {
  readonly waiter: TurnWaiter | null;
  readonly notifyParentThreadId: string | null;
}

type ThreadLifecycle =
  | { readonly kind: "opening"; readonly promise: Promise<ActiveThread> }
  | { readonly kind: "compacting"; readonly done: Promise<void> }
  | { readonly kind: "closing"; readonly done: Promise<void> };

interface ActiveThread {
  readonly threadId: string;
  readonly agentSlug: string;
  readonly harness: string;
  readonly handle: HarnessSessionHandle;
  readonly currentWaiters: TurnWaiter[];
  readonly queuedEntries: QueuedTurnEntry[];
  pendingSystemPrompt: string | null;
  promptSnapshotHash: string | null;
  refreshPromptAfterTurn: boolean;
  manualCompacting: boolean;
  pendingDelivers: number;
  turnInFlight: boolean;
  currentTurnSeq: number;
  turnStartedAt: number | null;
  turnText: string;
  textSegmentStart: number;
  yieldedSilent: boolean;
  stepYieldTimer: ReturnType<typeof setTimeout> | null;
  currentTool: string | null;
  recentTools: string[];
  notifyParentForTurn: { readonly parentThreadId: string; readonly turnSeq: number } | null;
  stopRequestedByParent: boolean;
  lastActivityAt: number;
  deliverChain: Promise<void>;
}

export interface AskInput {
  readonly agentSlug?: string;
  readonly threadId?: string;
  readonly parentThreadId?: string;
  readonly notifyParentThreadId?: string;
  readonly prompt: string;
  readonly deliveryPrompt?: string;
  readonly deliverWhen?: HarnessDeliverWhen;
  readonly harness?: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly async?: boolean;
  readonly source?: ThreadSource;
  readonly images?: readonly HarnessInputImage[];
  readonly onDelivered?: (landed: HarnessDeliverLanded) => void;
  readonly onToolCall?: (toolName: string) => void;
  readonly onTextSegment?: (text: string) => void;
}

export type AskResult =
  | ({
      readonly async: true;
      readonly threadId: string;
      readonly accepted: true;
    } & ({ readonly queued: true } | { readonly turnSeq: number }))
  | {
      readonly async: false;
      readonly threadId: string;
      readonly messageId: string;
      readonly reply: string;
      readonly steered?: boolean;
    };

export interface ThreadRuntimeStatus {
  readonly active: boolean;
  readonly running: boolean;
  readonly activeModel: string | null;
  readonly activeEffort: string | null;
  readonly contextUsage: HarnessContextUsage | null;
  readonly currentTool: string | null;
  readonly recentTools: readonly string[];
  readonly outputChars: number;
  readonly outputPreview: string | null;
  readonly elapsedMs: number | null;
}

export interface ThreadStatusDetail {
  readonly thread: ThreadRecord;
  readonly runtime: ThreadRuntimeStatus;
  readonly lastReply: {
    readonly messageId: string;
    readonly content: string;
    readonly truncated: boolean;
    readonly createdAt: number;
  } | null;
  readonly children: {
    readonly total: number;
    readonly running: number;
  };
}

export interface ChildCompletionNotice extends ChildCompletionNoticeSummary {
  readonly parentThreadId: string;
}

export type CompactThreadResult = HarnessCompactResult & {
  readonly thread: ThreadRecord;
  readonly before: HarnessContextUsage | null;
  readonly after: HarnessContextUsage | null;
};

const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
const EVICT_INTERVAL_MS = 60_000;
const DEFAULT_STEP_YIELD_FLUSH_MS = 400;
const RECENT_TOOLS_CAP = 20;
const PREVIEW_CHAR_CAP = 2000;
const LIVE_TAIL_CHARS = 400;
const MAX_BACKGROUND_NOTES = 5;
const MAX_BACKGROUND_EXCERPT_CHARS = 300;

function clipText(
  text: string,
  limit: number,
): { readonly content: string; readonly truncated: boolean } {
  if (text.length <= limit) {
    return { content: text, truncated: false };
  }
  return {
    content: `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars; pass --full to read all]`,
    truncated: true,
  };
}

function tailPreview(text: string, limit: number): string | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= limit) {
    return trimmed;
  }
  return `…${trimmed.slice(-limit)}`;
}

export class ThreadManager {
  private readonly store: AnvaStore;
  private readonly harness: HarnessAdapter;
  private readonly paths: AnvaPaths;
  private readonly idleTtlMs: number;
  private readonly getApiConfig: () => { readonly url: string; readonly token: string };
  private readonly onBackgroundReply?: (input: {
    readonly threadId: string;
    readonly agentSlug: string;
    readonly reply: string;
  }) => Promise<void>;
  private readonly active = new Map<string, ActiveThread>();
  private readonly lifecycle = new Map<string, ThreadLifecycle>();
  private readonly pendingParentNotices = new Map<string, ChildCompletionNotice[]>();
  private readonly backgroundNotes = new Map<string, BackgroundDeliveryNote[]>();
  private readonly flushingParents = new Set<string>();
  private readonly evictTimer: ReturnType<typeof setInterval>;

  constructor(options: {
    readonly store: AnvaStore;
    readonly harness: HarnessAdapter;
    readonly paths: AnvaPaths;
    readonly idleTtlMs?: number;
    readonly getApiConfig: () => { readonly url: string; readonly token: string };
    readonly onBackgroundReply?: (input: {
      readonly threadId: string;
      readonly agentSlug: string;
      readonly reply: string;
    }) => Promise<void>;
  }) {
    this.store = options.store;
    this.harness = options.harness;
    this.paths = options.paths;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.getApiConfig = options.getApiConfig;
    this.onBackgroundReply = options.onBackgroundReply;

    this.evictTimer = setInterval(() => {
      void this.evictIdleSessions();
    }, EVICT_INTERVAL_MS);
    this.evictTimer.unref();
  }

  recoverStaleThreads(): number {
    return this.store.recoverStaleRunningThreads(Date.now());
  }

  async ask(input: AskInput): Promise<AskResult> {
    const hasImages = (input.images?.length ?? 0) > 0;
    if (!input.prompt.trim() && !hasImages) {
      throw new AnvaError("prompt_required", "Provide a non-empty prompt.", 400);
    }

    if (input.parentThreadId && !this.store.getThread(input.parentThreadId)) {
      throw new AnvaError(
        "thread_not_found",
        `Parent thread "${input.parentThreadId}" was not found.`,
        404,
      );
    }
    if (input.notifyParentThreadId) {
      if (input.threadId && input.notifyParentThreadId === input.threadId) {
        throw new AnvaError("invalid_request", "A thread cannot notify itself as parent.", 400);
      }
      if (!this.store.getThread(input.notifyParentThreadId)) {
        throw new AnvaError(
          "thread_not_found",
          `Parent thread "${input.notifyParentThreadId}" was not found.`,
          404,
        );
      }
    }

    let thread: ThreadRecord;
    if (input.threadId) {
      const existing = this.store.getThread(input.threadId);
      if (!existing) {
        throw new AnvaError("thread_not_found", `Thread "${input.threadId}" was not found.`, 404);
      }
      if (this.lifecycle.get(existing.id)?.kind === "compacting") {
        throw new AnvaError(
          "thread_busy",
          `Thread "${existing.id}" is compacting; wait for it to finish before sending a message.`,
          409,
        );
      }
      if (input.harness && input.harness !== existing.harness) {
        throw new AnvaError(
          "harness_immutable",
          `Thread "${existing.id}" is pinned to harness "${existing.harness}". Create a new thread to use "${input.harness}".`,
          400,
        );
      }
      if (input.model !== undefined && input.model !== existing.model) {
        thread = await this.switchModel(
          existing.id,
          input.model,
          input.effort !== undefined ? { effort: input.effort } : undefined,
        );
      } else if (input.effort !== undefined && input.effort !== existing.effort) {
        thread = await this.switchEffort(existing.id, input.effort);
      } else {
        thread = existing;
      }
    } else {
      if (!input.agentSlug) {
        throw new AnvaError(
          "agent_required",
          "Specify an agent slug or an existing --thread <id>.",
          400,
        );
      }
      const agent = this.store.getAgent(input.agentSlug);
      if (!agent) {
        throw new AnvaError("agent_not_found", `Agent "${input.agentSlug}" was not found.`, 404);
      }
      const selectedHarness = input.harness ?? agent.defaultHarness;
      if (!this.harness.has(selectedHarness)) {
        throw new AnvaError(
          "harness_unknown",
          `Unknown harness "${selectedHarness}". Run "anva harnesses" to inspect installed harnesses.`,
          400,
        );
      }
      if (this.harness.refusesEnv(selectedHarness)) {
        throw new AnvaError(
          "harness_unsupported",
          `Harness "${selectedHarness}" does not support custom environment variables, which Anva requires.`,
          400,
        );
      }
      const selectedModel =
        input.model !== undefined
          ? input.model
          : selectedHarness === agent.defaultHarness
            ? agent.defaultModel
            : null;
      const selectedEffort = input.effort ?? null;
      if (selectedEffort !== null) {
        await this.validateEffort(selectedHarness, agent.slug, selectedModel, selectedEffort);
      }
      const [firstLine = ""] = input.prompt.trim().split(/\r?\n/, 1);
      thread = this.store.createThread({
        agentSlug: agent.slug,
        parentThreadId: input.parentThreadId ?? null,
        title: firstLine.slice(0, 80),
        source: input.source ?? "cli",
        harness: selectedHarness,
        model: selectedModel,
        effort: selectedEffort,
      });
    }

    const warmSession = !this.lifecycle.has(thread.id) ? this.active.get(thread.id) : undefined;
    const session = warmSession ?? (await this.ensureSession(thread));
    if (!warmSession) {
      if (this.lifecycle.get(thread.id)?.kind === "compacting") {
        throw new AnvaError(
          "thread_busy",
          `Thread "${thread.id}" is compacting; wait for it to finish before sending a message.`,
          409,
        );
      }
      if (this.active.get(thread.id) !== session) {
        throw new AnvaError(
          "thread_busy",
          `Thread "${thread.id}" session changed while opening; retry the message.`,
          409,
        );
      }
    }
    if (session.stepYieldTimer) {
      this.flushYieldedReply(session);
    }
    this.store.insertMessage({
      agentSlug: thread.agentSlug,
      threadId: thread.id,
      role: "user",
      content: input.prompt,
    });
    const now = Date.now();
    session.lastActivityAt = now;
    this.store.touchThread(thread.id, now);

    const inputId = randomUUID();
    const wirePrompt = input.deliveryPrompt ?? input.prompt;
    if (input.async) {
      const turnSeq = await this.deliverSerialized(session, wirePrompt, inputId, null, input);
      return {
        async: true,
        threadId: thread.id,
        accepted: true,
        ...(turnSeq === null ? { queued: true } : { turnSeq }),
      };
    }

    return new Promise<AskResult>((resolve, reject) => {
      const waiter: TurnWaiter = {
        resolve,
        reject,
        onToolCall: input.onToolCall,
        onTextSegment: input.onTextSegment,
        steered: false,
      };
      void this.deliverSerialized(session, wirePrompt, inputId, waiter, input).catch(reject);
    });
  }

  private findModelEntry(
    modelList: HarnessModelList | null,
    model: string | null,
  ): HarnessModel | undefined {
    if (modelList?.kind !== "ok") {
      return undefined;
    }
    return model !== null
      ? modelList.models.find((m) => m.id === model)
      : modelList.models.find((m) => m.isDefault);
  }

  private isThreadBusy(threadId: string): boolean {
    const op = this.lifecycle.get(threadId);
    if (op && op.kind !== "closing") {
      return true;
    }
    const session = this.active.get(threadId);
    return Boolean(
      session &&
      (session.turnInFlight ||
        session.pendingDelivers > 0 ||
        session.manualCompacting ||
        session.handle.isRunning()),
    );
  }

  private assertIdle(threadId: string, action: string): void {
    if (this.isThreadBusy(threadId)) {
      throw new AnvaError(
        "thread_busy",
        `Thread "${threadId}" has an active turn; stop it before ${action}.`,
        409,
      );
    }
  }

  private closeSession(session: ActiveThread): Promise<void> {
    if (this.active.get(session.threadId) === session) {
      this.active.delete(session.threadId);
    }
    let releaseClose!: () => void;
    const done = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const entry: ThreadLifecycle = { kind: "closing", done };
    const existingOp = this.lifecycle.get(session.threadId);
    if (!existingOp || existingOp.kind === "closing") {
      this.lifecycle.set(session.threadId, entry);
    }
    const work = session.handle
      .dispose()
      .catch(() => {})
      .finally(() => {
        if (this.lifecycle.get(session.threadId) === entry) {
          this.lifecycle.delete(session.threadId);
        }
        releaseClose();
      });
    return work;
  }

  private async disposeIdleSession(threadId: string, action: string): Promise<void> {
    this.assertIdle(threadId, action);
    const op = this.lifecycle.get(threadId);
    if (op?.kind === "closing") {
      await op.done;
      this.assertIdle(threadId, action);
    }
    const existing = this.active.get(threadId);
    if (existing) {
      await this.closeSession(existing);
    }
  }

  private async fetchModelCatalog(harnessId: string, agentSlug: string): Promise<HarnessModelList> {
    const agentHome = this.paths.agentHome(agentSlug);
    const modelList = await this.harness.models(harnessId, agentHome);
    if (modelList.kind === "unauthenticated") {
      throw new AnvaError(
        "harness_unauthenticated",
        modelList.detail ?? `Harness "${harnessId}" is not signed in.`,
        401,
      );
    }
    return modelList;
  }

  private assertModelInCatalog(
    harnessId: string,
    modelList: HarnessModelList,
    model: string,
  ): HarnessModel | null {
    if (modelList.kind !== "ok") {
      return null;
    }
    const match = modelList.models.find((m) => m.id === model);
    if (!match) {
      throw new AnvaError(
        "model_not_supported",
        `Model "${model}" is not supported by harness "${harnessId}".`,
        400,
      );
    }
    if (match.disabledReason) {
      throw new AnvaError("model_disabled", match.disabledReason, 400);
    }
    return match;
  }

  private assertEffortInCatalog(
    harnessId: string,
    modelList: HarnessModelList,
    model: string | null,
    effort: string,
  ): void {
    if (modelList.kind !== "ok") {
      return;
    }
    const entry = this.findModelEntry(modelList, model);
    if (!entry) {
      if (model !== null) {
        throw new AnvaError(
          "model_not_supported",
          `Model "${model}" is not supported by harness "${harnessId}".`,
          400,
        );
      }
      return;
    }
    if (!entry.effortLevels || entry.effortLevels.length === 0) {
      if (entry.effortUnavailableReason) {
        return;
      }
      throw new AnvaError(
        "effort_not_supported",
        `Model "${entry.id}" on harness "${harnessId}" does not support reasoning effort levels.`,
        400,
      );
    }
    if (!entry.effortLevels.includes(effort)) {
      throw new AnvaError(
        "effort_not_supported",
        `Effort "${effort}" is not supported by model "${entry.id}" on harness "${harnessId}". Supported levels: ${entry.effortLevels.join(", ")}.`,
        400,
      );
    }
  }

  async validateModel(harnessId: string, agentSlug: string, model: string): Promise<void> {
    const modelList = await this.fetchModelCatalog(harnessId, agentSlug);
    this.assertModelInCatalog(harnessId, modelList, model);
  }

  async validateEffort(
    harnessId: string,
    agentSlug: string,
    model: string | null,
    effort: string,
  ): Promise<void> {
    const modelList = await this.fetchModelCatalog(harnessId, agentSlug);
    this.assertEffortInCatalog(harnessId, modelList, model, effort);
  }

  async switchModel(
    threadId: string,
    model: string | null,
    options?: { readonly effort?: string | null },
  ): Promise<ThreadRecord> {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new AnvaError("thread_not_found", `Thread "${threadId}" was not found.`, 404);
    }
    this.assertIdle(threadId, "switching models");

    const explicitEffort = options?.effort;
    const mustValidate =
      model !== null || (explicitEffort !== undefined && explicitEffort !== null);
    const modelList = mustValidate
      ? await this.fetchModelCatalog(thread.harness, thread.agentSlug)
      : thread.effort !== null || (explicitEffort === null && thread.nativeSessionId !== null)
        ? await this.fetchModelCatalog(thread.harness, thread.agentSlug).catch(() => null)
        : null;

    if (model !== null && modelList) {
      this.assertModelInCatalog(thread.harness, modelList, model);
    }

    const targetEntry = this.findModelEntry(modelList, model);
    const defaultForResume =
      thread.nativeSessionId !== null && targetEntry?.defaultEffort
        ? targetEntry.defaultEffort
        : null;

    let nextEffort: string | null | undefined;
    if (explicitEffort !== undefined) {
      if (explicitEffort !== null) {
        if (modelList) {
          this.assertEffortInCatalog(thread.harness, modelList, model, explicitEffort);
        }
        nextEffort = explicitEffort;
      } else {
        nextEffort = defaultForResume;
      }
    } else if (
      thread.effort !== null &&
      targetEntry &&
      !targetEntry.effortUnavailableReason &&
      !targetEntry.effortLevels?.includes(thread.effort)
    ) {
      nextEffort = defaultForResume;
    }

    await this.disposeIdleSession(threadId, "switching models");
    return this.store.updateThreadModel(threadId, model, nextEffort);
  }

  async switchEffort(threadId: string, effort: string | null): Promise<ThreadRecord> {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new AnvaError("thread_not_found", `Thread "${threadId}" was not found.`, 404);
    }
    this.assertIdle(threadId, "switching reasoning effort");

    let storedEffort: string | null = effort;
    if (effort !== null) {
      await this.validateEffort(thread.harness, thread.agentSlug, thread.model, effort);
    } else if (thread.nativeSessionId !== null) {
      const modelList = await this.fetchModelCatalog(thread.harness, thread.agentSlug).catch(
        () => null,
      );
      const entry = this.findModelEntry(modelList, thread.model);
      if (entry?.defaultEffort) {
        storedEffort = entry.defaultEffort;
      }
    }

    await this.disposeIdleSession(threadId, "switching reasoning effort");
    return this.store.updateThreadEffort(threadId, storedEffort);
  }

  async stopThread(
    threadId: string,
    options?: { readonly requestedByThreadId?: string },
  ): Promise<{ readonly stopped: boolean }> {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new AnvaError("thread_not_found", `Thread "${threadId}" was not found.`, 404);
    }
    const session = this.active.get(threadId);
    if (!session) {
      return { stopped: false };
    }
    if (
      options?.requestedByThreadId &&
      session.notifyParentForTurn?.parentThreadId === options.requestedByThreadId
    ) {
      session.stopRequestedByParent = true;
    }
    await session.handle.abort();
    return { stopped: true };
  }

  async compactThread(threadId: string): Promise<CompactThreadResult> {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new AnvaError("thread_not_found", `Thread "${threadId}" was not found.`, 404);
    }
    const declared = this.harness.manualCompaction?.(thread.harness);
    if (declared?.kind === "unsupported") {
      return {
        kind: "unsupported",
        reason: declared.reason,
        thread,
        before: null,
        after: null,
      };
    }

    if (this.isThreadBusy(threadId)) {
      throw new AnvaError(
        "thread_busy",
        `Thread "${threadId}" has an active turn; wait for it to finish or /stop it before compacting.`,
        409,
      );
    }

    const prevOp = this.lifecycle.get(threadId);
    const prevClose = prevOp?.kind === "closing" ? prevOp.done : null;
    let releaseCompact!: () => void;
    const compactDone = new Promise<void>((resolve) => {
      releaseCompact = resolve;
    });
    const compactEntry: ThreadLifecycle = { kind: "compacting", done: compactDone };
    this.lifecycle.set(threadId, compactEntry);

    try {
      if (prevClose) {
        await prevClose;
      }

      const currentThread = this.store.getThread(threadId) ?? thread;
      const existing = this.active.get(threadId);
      if (
        existing &&
        (existing.turnInFlight || existing.pendingDelivers > 0 || existing.handle.isRunning())
      ) {
        throw new AnvaError(
          "thread_busy",
          `Thread "${threadId}" has an active turn; wait for it to finish or /stop it before compacting.`,
          409,
        );
      }
      if (!existing && !currentThread.nativeSessionId) {
        throw new AnvaError(
          "invalid_request",
          "Thread has no conversation history to compact yet.",
          400,
        );
      }

      const behavior = this.harness.resumeAppendBehavior?.(currentThread.harness) ?? "immediate";
      const latestSnapshot = this.buildLatestPromptSnapshot(currentThread.agentSlug);

      let session: ActiveThread;
      let stagedNextCompactionSnapshot: { readonly content: string; readonly hash: string } | null =
        null;

      if (
        behavior === "next_compaction" &&
        currentThread.nativeSessionId &&
        !existing?.handle.noAppendSystemPrompt &&
        latestSnapshot.hash !== currentThread.promptSnapshotHash
      ) {
        if (existing) {
          this.active.delete(threadId);
          await existing.handle.dispose();
        }
        stagedNextCompactionSnapshot = latestSnapshot;
        session = await this.openSession(currentThread, {
          overridePromptSnapshot: latestSnapshot,
        });
      } else {
        session = existing ?? (await this.openSession(currentThread));
      }

      if (session.turnInFlight || session.handle.isRunning()) {
        throw new AnvaError(
          "thread_busy",
          `Thread "${threadId}" has an active turn; wait for it to finish or /stop it before compacting.`,
          409,
        );
      }
      if (!session.handle.compact) {
        const usage = session.handle.contextUsage();
        if (stagedNextCompactionSnapshot) {
          if (this.active.get(threadId) === session) {
            this.active.delete(threadId);
          }
          await session.handle.dispose().catch(() => {});
        }
        return {
          kind: "unsupported",
          reason: `Harness "${currentThread.harness}" does not support manual compaction.`,
          thread: currentThread,
          before: usage,
          after: usage,
        };
      }

      const before = session.handle.contextUsage();
      session.manualCompacting = true;
      let outcome: HarnessCompactResult;
      try {
        outcome = await session.handle.compact();
      } catch (error) {
        if (stagedNextCompactionSnapshot) {
          if (this.active.get(threadId) === session) {
            this.active.delete(threadId);
          }
          await session.handle.dispose().catch(() => {});
        }
        throw error;
      } finally {
        session.manualCompacting = false;
      }
      const after = session.handle.contextUsage();
      session.lastActivityAt = Date.now();

      if (stagedNextCompactionSnapshot) {
        if (outcome.kind === "completed" && !session.handle.noAppendSystemPrompt) {
          const savedHash = this.store.bindThreadSession(threadId, {
            promptSnapshotContent: stagedNextCompactionSnapshot.content,
          });
          session.promptSnapshotHash = savedHash;
        } else {
          if (this.active.get(threadId) === session) {
            this.active.delete(threadId);
          }
          await session.handle.dispose().catch(() => {});
        }
      } else if (
        outcome.kind === "completed" &&
        behavior === "immediate" &&
        !session.handle.noAppendSystemPrompt
      ) {
        const postCompactLatest = this.buildLatestPromptSnapshot(currentThread.agentSlug);
        if (session.promptSnapshotHash !== postCompactLatest.hash) {
          this.store.setThreadPromptSnapshotHash(threadId, null);
          if (this.active.get(threadId) === session) {
            this.active.delete(threadId);
          }
          await session.handle.dispose().catch(() => {});
        }
      }

      const updatedThread = this.store.getThread(threadId) ?? currentThread;
      return {
        ...outcome,
        thread: updatedThread,
        before,
        after,
      };
    } finally {
      if (this.lifecycle.get(threadId) === compactEntry) {
        this.lifecycle.delete(threadId);
      }
      releaseCompact();
      if (this.pendingParentNotices.has(threadId) && !this.isThreadBusy(threadId)) {
        this.scheduleParentWakeup(threadId);
      }
    }
  }

  getThreadRuntimeStatus(threadId: string): ThreadRuntimeStatus {
    const session = this.active.get(threadId);
    if (!session) {
      return {
        active: false,
        running: false,
        activeModel: null,
        activeEffort: null,
        contextUsage: null,
        currentTool: null,
        recentTools: [],
        outputChars: 0,
        outputPreview: null,
        elapsedMs: null,
      };
    }
    const running = session.turnInFlight || session.handle.isRunning();
    return {
      active: true,
      running,
      activeModel: session.handle.activeModel(),
      activeEffort: session.handle.activeEffort?.() ?? null,
      contextUsage: session.handle.contextUsage(),
      currentTool: running ? session.currentTool : null,
      recentTools: [...session.recentTools],
      outputChars: session.turnText.length,
      outputPreview: tailPreview(session.turnText, LIVE_TAIL_CHARS),
      elapsedMs:
        running && session.turnStartedAt !== null
          ? Math.max(0, Date.now() - session.turnStartedAt)
          : null,
    };
  }

  getThreadStatus(threadId: string): ThreadStatusDetail {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new AnvaError("thread_not_found", `Thread "${threadId}" was not found.`, 404);
    }
    const runtime = this.getThreadRuntimeStatus(threadId);
    const latest = this.store.getLatestAssistantMessage(threadId);
    let lastReply: ThreadStatusDetail["lastReply"] = null;
    if (latest) {
      const clipped = clipText(latest.content, PREVIEW_CHAR_CAP);
      lastReply = {
        messageId: latest.id,
        content: clipped.content,
        truncated: clipped.truncated,
        createdAt: latest.createdAt,
      };
    }
    return {
      thread,
      runtime,
      lastReply,
      children: this.store.countChildThreads(threadId),
    };
  }

  noteBackgroundDelivery(threadId: string, note: BackgroundDeliveryNote): void {
    const compact = note.excerpt.trim().replace(/\s+/g, " ");
    if (!compact) {
      return;
    }
    const excerpt =
      compact.length <= MAX_BACKGROUND_EXCERPT_CHARS
        ? compact
        : `${compact.slice(0, MAX_BACKGROUND_EXCERPT_CHARS - 3).trimEnd()}...`;
    const list = this.backgroundNotes.get(threadId) ?? [];
    list.push({ origin: note.origin, excerpt });
    if (list.length > MAX_BACKGROUND_NOTES) {
      list.splice(0, list.length - MAX_BACKGROUND_NOTES);
    }
    this.backgroundNotes.set(threadId, list);
  }

  async shutdown(): Promise<void> {
    clearInterval(this.evictTimer);
    this.pendingParentNotices.clear();
    this.backgroundNotes.clear();
    const daemonErr = new AnvaError("daemon_stopped", "Anva daemon is shutting down.", 503);

    const sessions = [...this.active.values()];
    this.active.clear();
    await Promise.all(
      sessions.map(async (session) => {
        this.clearStepYieldTimer(session);
        if (session.turnInFlight) {
          this.store.markThreadTurnEnded(session.threadId, {
            status: "interrupted",
            lastError: "Anva daemon is shutting down.",
          });
        }
        this.rejectWaiters(session, daemonErr);
        await session.handle.dispose().catch(() => {});
      }),
    );
  }

  private buildLatestPromptSnapshot(agentSlug: string): {
    readonly content: string;
    readonly hash: string;
  } {
    const agent = this.store.getAgent(agentSlug);
    if (!agent) {
      throw new AnvaError("agent_not_found", `Agent "${agentSlug}" was not found.`, 404);
    }
    const agentHome = this.paths.agentHome(agent.slug);
    const agentEnv = loadAgentEnv(agentHome);
    const content = buildSystemPromptSnapshot({
      agentSlug: agent.slug,
      agentName: agent.name,
      agentHome,
      persona: readPersona(agentHome),
      memory: readMemory(agentHome),
      envNames: agentEnv.names,
    });
    return { content, hash: hashPromptSnapshot(content) };
  }

  private async ensureSession(thread: ThreadRecord): Promise<ActiveThread> {
    while (true) {
      const op = this.lifecycle.get(thread.id);
      if (op?.kind === "closing") {
        await op.done;
        continue;
      }
      if (op?.kind === "compacting") {
        throw new AnvaError(
          "thread_busy",
          `Thread "${thread.id}" is compacting; wait for it to finish before sending a message.`,
          409,
        );
      }
      if (op?.kind === "opening") {
        return op.promise;
      }
      const existing = this.active.get(thread.id);
      if (existing) {
        return existing;
      }

      const latestThread = this.store.getThread(thread.id) ?? thread;
      let openEntry: ThreadLifecycle | undefined;
      const openPromise = this.openSession(latestThread).finally(() => {
        if (openEntry && this.lifecycle.get(thread.id) === openEntry) {
          this.lifecycle.delete(thread.id);
        }
      });
      openEntry = { kind: "opening", promise: openPromise };
      this.lifecycle.set(thread.id, openEntry);
      return openPromise;
    }
  }

  private async openSession(
    thread: ThreadRecord,
    options?: {
      readonly overridePromptSnapshot?: { readonly content: string; readonly hash: string };
    },
  ): Promise<ActiveThread> {
    const agent = this.store.getAgent(thread.agentSlug);
    if (!agent) {
      throw new AnvaError("agent_not_found", `Agent "${thread.agentSlug}" was not found.`, 404);
    }
    const agentHome = this.paths.agentHome(agent.slug);
    const agentEnv = loadAgentEnv(agentHome);
    const api = this.getApiConfig();
    if (this.harness.refusesEnv(thread.harness)) {
      throw new AnvaError(
        "harness_unsupported",
        `Harness "${thread.harness}" does not support custom environment variables, which Anva requires.`,
        400,
      );
    }

    const injectedEnv: Record<string, string> = {
      ...agentEnv.vars,
      ANVA_API: api.url,
      ANVA_TOKEN: api.token,
      ANVA_AGENT_SLUG: agent.slug,
      ANVA_THREAD_ID: thread.id,
    };

    let appendSystemPrompt: string;
    let resolvedHash: string;
    let shouldPersistSnapshot = false;

    if (options?.overridePromptSnapshot) {
      appendSystemPrompt = options.overridePromptSnapshot.content;
      resolvedHash = options.overridePromptSnapshot.hash;
    } else {
      const saved = thread.promptSnapshotHash
        ? this.store.getPromptSnapshot(thread.promptSnapshotHash)
        : null;
      if (saved !== null && thread.promptSnapshotHash) {
        appendSystemPrompt = saved;
        resolvedHash = thread.promptSnapshotHash;
      } else {
        const latest = this.buildLatestPromptSnapshot(agent.slug);
        appendSystemPrompt = latest.content;
        resolvedHash = latest.hash;
        shouldPersistSnapshot = true;
      }
    }

    let stateRef: ActiveThread | undefined;
    const handle = await this.harness.open(
      {
        harness: thread.harness,
        model: thread.model,
        effort: thread.effort,
        cwd: agentHome,
        resume: thread.nativeSessionId,
        appendSystemPrompt,
        env: injectedEnv,
      },
      {
        onTextDelta: (text) => {
          if (!stateRef) return;
          this.clearStepYieldTimer(stateRef);
          stateRef.turnText += text;
          stateRef.currentTool = null;
          stateRef.lastActivityAt = Date.now();
        },
        onToolCallStarted: (toolName) => {
          if (!stateRef) return;
          this.clearStepYieldTimer(stateRef);
          stateRef.lastActivityAt = Date.now();
          stateRef.currentTool = toolName;
          stateRef.recentTools.push(toolName);
          if (stateRef.recentTools.length > RECENT_TOOLS_CAP) {
            stateRef.recentTools.splice(0, stateRef.recentTools.length - RECENT_TOOLS_CAP);
          }
          this.flushTextSegment(stateRef);
          for (const waiter of stateRef.currentWaiters) {
            waiter.onToolCall?.(toolName);
          }
        },
        onUsage: () => {
          if (!stateRef) return;
          this.handleUsageSignal(stateRef);
        },
        onCompactionEnded: (outcome) => {
          if (!stateRef) return;
          this.handleCompactionEnded(stateRef, outcome);
        },
        onTurnEnded: (outcome) => {
          if (!stateRef) return;
          this.handleTurnEnded(stateRef, outcome);
        },
        onExited: (reason) => {
          if (!stateRef) return;
          this.handleExited(stateRef, reason);
        },
      },
    );

    const persistSnapshot = shouldPersistSnapshot && !handle.noAppendSystemPrompt;
    let effectiveHash: string | null = handle.noAppendSystemPrompt ? null : resolvedHash;
    if (!thread.nativeSessionId || persistSnapshot) {
      const savedHash = this.store.bindThreadSession(thread.id, {
        ...(!thread.nativeSessionId ? { nativeSessionId: handle.id } : {}),
        ...(persistSnapshot ? { promptSnapshotContent: appendSystemPrompt } : {}),
      });
      if (persistSnapshot) {
        effectiveHash = savedHash;
      }
    }

    const state: ActiveThread = {
      threadId: thread.id,
      agentSlug: thread.agentSlug,
      harness: thread.harness,
      handle,
      currentWaiters: [],
      queuedEntries: [],
      pendingSystemPrompt:
        !thread.nativeSessionId && handle.noAppendSystemPrompt && appendSystemPrompt
          ? appendSystemPrompt
          : null,
      promptSnapshotHash: effectiveHash,
      refreshPromptAfterTurn: false,
      manualCompacting: false,
      pendingDelivers: 0,
      turnInFlight: false,
      currentTurnSeq: thread.turnSeq,
      turnStartedAt: null,
      turnText: "",
      textSegmentStart: 0,
      yieldedSilent: false,
      stepYieldTimer: null,
      currentTool: null,
      recentTools: [],
      notifyParentForTurn: null,
      stopRequestedByParent: false,
      lastActivityAt: Date.now(),
      deliverChain: Promise.resolve(),
    };
    stateRef = state;

    this.active.set(thread.id, state);
    return state;
  }

  private handleCompactionEnded(session: ActiveThread, outcome: HarnessCompactionOutcome): void {
    if (
      outcome !== "completed" ||
      session.manualCompacting ||
      session.handle.noAppendSystemPrompt
    ) {
      return;
    }
    const behavior = this.harness.resumeAppendBehavior?.(session.harness) ?? "immediate";
    if (behavior === "omit") {
      return;
    }
    if (
      session.turnInFlight ||
      session.pendingDelivers > 0 ||
      session.queuedEntries.length > 0 ||
      session.handle.isRunning()
    ) {
      session.refreshPromptAfterTurn = true;
      return;
    }
    this.schedulePromptRefreshRecycle(session);
  }

  private schedulePromptRefreshRecycle(session: ActiveThread): void {
    if (this.active.get(session.threadId) !== session) {
      return;
    }
    try {
      const latest = this.buildLatestPromptSnapshot(session.agentSlug);
      if (session.promptSnapshotHash === latest.hash) {
        return;
      }
      this.store.setThreadPromptSnapshotHash(session.threadId, null);
    } catch {
      // Never block turn settlement if disk/DB refresh fails; keep flag so a later turn can retry.
      session.refreshPromptAfterTurn = true;
      return;
    }
    void this.closeSession(session);
  }

  private clearStepYieldTimer(session: ActiveThread): void {
    if (session.stepYieldTimer) {
      clearTimeout(session.stepYieldTimer);
      session.stepYieldTimer = null;
    }
  }

  private handleUsageSignal(session: ActiveThread): void {
    // A background task can keep ACP open after a model step. Only split
    // replies when a live consumer can receive them before turn_ended.
    if (
      !session.turnInFlight ||
      !session.turnText.trim() ||
      !session.currentWaiters.some((waiter) => waiter.onTextSegment)
    ) {
      return;
    }
    session.lastActivityAt = Date.now();
    this.clearStepYieldTimer(session);
    session.stepYieldTimer = setTimeout(() => {
      this.flushYieldedReply(session);
    }, DEFAULT_STEP_YIELD_FLUSH_MS);
    session.stepYieldTimer.unref();
  }

  private flushYieldedReply(session: ActiveThread): void {
    this.clearStepYieldTimer(session);
    this.flushTextSegment(session);
    const persisted = session.turnText;
    session.turnText = "";
    session.textSegmentStart = 0;
    // Preserve silence on completion even if the sentinel was already consumed.
    session.yieldedSilent = !persisted.trim();
    if (session.yieldedSilent) return;
    this.persistAssistant(session, persisted);
    session.lastActivityAt = Date.now();
    this.store.touchThread(session.threadId, session.lastActivityAt);
  }

  private persistAssistant(session: ActiveThread, content: string): string {
    if (!content) return "";
    return this.store.insertMessage({
      agentSlug: session.agentSlug,
      threadId: session.threadId,
      role: "assistant",
      content,
    }).id;
  }

  private flushTextSegment(session: ActiveThread): void {
    const start = session.textSegmentStart;
    const segment = session.turnText.slice(start);
    if (isSilentReply(segment)) {
      session.turnText = session.turnText.slice(0, start);
      session.textSegmentStart = start;
      return;
    }
    session.textSegmentStart = session.turnText.length;
    if (!segment.trim()) {
      return;
    }
    for (const waiter of session.currentWaiters) {
      waiter.onTextSegment?.(segment);
    }
  }

  private beginActiveTurn(
    session: ActiveThread,
    waiter: TurnWaiter | null,
    notifyParentThreadId?: string | null,
  ): void {
    const startedAt = Date.now();
    const started = this.store.markThreadTurnStarted(session.threadId, startedAt);
    session.turnInFlight = true;
    session.yieldedSilent = false;
    session.currentTurnSeq = started.turnSeq;
    session.turnStartedAt = startedAt;
    session.currentTool = null;
    session.recentTools = [];
    session.stopRequestedByParent = false;
    session.notifyParentForTurn = notifyParentThreadId
      ? { parentThreadId: notifyParentThreadId, turnSeq: started.turnSeq }
      : null;
    if (waiter) {
      session.currentWaiters.push(waiter);
    }
  }

  private deliverSerialized(
    session: ActiveThread,
    text: string,
    inputId: string,
    waiter: TurnWaiter | null,
    { images, deliverWhen, notifyParentThreadId, onDelivered, source }: AskInput,
  ): Promise<number | null> {
    session.pendingDelivers += 1;
    let releasedPending = false;
    const releasePending = () => {
      if (!releasedPending) {
        releasedPending = true;
        session.pendingDelivers = Math.max(0, session.pendingDelivers - 1);
      }
    };
    const run = session.deliverChain
      .then(async () => {
        // Pre-arm waiter before awaiting deliver() so fast or microtask turn completions never miss it.
        const preArmed = !session.turnInFlight;
        if (preArmed) {
          this.beginActiveTurn(session, waiter, notifyParentThreadId);
        }
        releasePending();

        const inlineSystem = session.pendingSystemPrompt;
        let wireText = text;
        let deliveredBackgroundNotes: BackgroundDeliveryNote[] | null = null;
        if (preArmed && !session.handle.isRunning() && source === "channel") {
          const notes = this.backgroundNotes.get(session.threadId);
          if (notes?.length) {
            deliveredBackgroundNotes = [...notes];
            wireText = formatRecentBackgroundDeliveries(deliveredBackgroundNotes, wireText);
          }
        }
        const deliveredText = inlineSystem
          ? wrapInlineSystemContext(inlineSystem, wireText)
          : wireText;

        let landed: HarnessDeliverLanded;
        try {
          landed = await session.handle.deliver(deliveredText, inputId, images, deliverWhen);
        } catch (error) {
          if (preArmed) {
            if (waiter) {
              const idx = session.currentWaiters.indexOf(waiter);
              if (idx >= 0) {
                session.currentWaiters.splice(idx, 1);
              }
            }
            if (session.currentWaiters.length === 0) {
              session.turnInFlight = false;
              session.turnStartedAt = null;
              session.currentTool = null;
              session.notifyParentForTurn = null;
              const detail = error instanceof Error ? error.message : String(error);
              this.store.markThreadTurnEnded(session.threadId, {
                status: "failed",
                lastError: detail,
              });
            }
          }
          throw error;
        }

        if (inlineSystem) {
          session.pendingSystemPrompt = null;
        }
        if (deliveredBackgroundNotes) {
          const current = this.backgroundNotes.get(session.threadId);
          if (current) {
            const deliveredSet = new Set(deliveredBackgroundNotes);
            const kept = current.filter((note) => !deliveredSet.has(note));
            if (kept.length > 0) {
              this.backgroundNotes.set(session.threadId, kept);
            } else {
              this.backgroundNotes.delete(session.threadId);
            }
          }
        }

        const queued = !preArmed && session.turnInFlight && landed === "queued";
        const mergedIntoActiveTurn = !preArmed && session.turnInFlight && !queued;
        if (!preArmed) {
          if (!session.turnInFlight) {
            this.beginActiveTurn(session, waiter, notifyParentThreadId);
          } else if (queued) {
            session.queuedEntries.push({
              waiter,
              notifyParentThreadId: notifyParentThreadId ?? null,
            });
          } else {
            if (waiter) {
              waiter.steered = true;
              session.currentWaiters.push(waiter);
            }
            if (notifyParentThreadId && !session.notifyParentForTurn) {
              session.notifyParentForTurn = {
                parentThreadId: notifyParentThreadId,
                turnSeq: session.currentTurnSeq,
              };
            }
          }
        }
        const turnSeq = queued ? null : session.currentTurnSeq;
        onDelivered?.(mergedIntoActiveTurn ? "steered" : landed);
        return turnSeq;
      })
      .finally(releasePending);
    session.deliverChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private handleTurnEnded(session: ActiveThread, outcome: HarnessTurnEnd): void {
    this.clearStepYieldTimer(session);
    const turnText = session.turnText;
    const reply = turnText.slice(session.textSegmentStart);
    const persistedText = isSilentReply(reply)
      ? turnText.slice(0, session.textSegmentStart).trimEnd()
      : turnText;
    if (outcome.kind !== "completed" && reply.trim().length > 0) {
      this.flushTextSegment(session);
    }
    session.turnText = "";
    session.textSegmentStart = 0;
    const now = Date.now();
    session.lastActivityAt = now;

    const waiters = session.currentWaiters.splice(0, session.currentWaiters.length);

    const messageId = this.persistAssistant(session, persistedText);
    const finalReply = session.yieldedSilent && !reply.trim() ? NO_REPLY_SENTINEL : reply;

    const finalStatus: Exclude<ThreadStatus, "idle" | "running"> =
      outcome.kind === "completed"
        ? "completed"
        : outcome.kind === "aborted"
          ? "aborted"
          : "failed";
    const lastError =
      outcome.kind === "completed"
        ? null
        : outcome.kind === "aborted"
          ? "Turn was stopped."
          : outcome.reason || "Harness turn failed.";
    this.store.markThreadTurnEnded(session.threadId, {
      status: finalStatus,
      lastError,
      endedAt: now,
    });

    const finishedTurnSeq = session.currentTurnSeq;
    const notifySpec = session.notifyParentForTurn;
    const stoppedByParent = session.stopRequestedByParent;
    const elapsedMs =
      session.turnStartedAt !== null ? Math.max(0, now - session.turnStartedAt) : null;

    session.currentTool = null;
    session.recentTools = [];
    session.turnStartedAt = null;
    session.notifyParentForTurn = null;
    session.stopRequestedByParent = false;

    const nextEntry = session.queuedEntries.shift();
    if (nextEntry) {
      this.beginActiveTurn(session, nextEntry.waiter, nextEntry.notifyParentThreadId);
    } else {
      session.turnInFlight = false;
      if (session.refreshPromptAfterTurn && session.pendingDelivers === 0) {
        session.refreshPromptAfterTurn = false;
        this.schedulePromptRefreshRecycle(session);
      }
    }

    if (outcome.kind === "completed") {
      for (const w of waiters) {
        w.resolve({
          async: false,
          threadId: session.threadId,
          messageId,
          reply: finalReply,
          ...(w.steered ? { steered: true } : {}),
        });
      }
    } else {
      const error =
        outcome.kind === "aborted"
          ? new AnvaError("turn_aborted", "Turn was stopped.", 499)
          : new AnvaError(
              outcome.failure ?? "turn_failed",
              outcome.reason || "Harness turn failed.",
              502,
            );
      for (const w of waiters) {
        w.reject(error);
      }
    }

    if (notifySpec && !(finalStatus === "aborted" && stoppedByParent)) {
      const clipped = clipText(turnText, PREVIEW_CHAR_CAP);
      this.enqueueParentNotice({
        parentThreadId: notifySpec.parentThreadId,
        childThreadId: session.threadId,
        childAgentSlug: session.agentSlug,
        harness: session.harness,
        status: finalStatus,
        turnSeq: finishedTurnSeq,
        elapsedMs,
        replyPreview: clipped.content,
        replyTruncated: clipped.truncated,
        error: lastError,
      });
    }

    if (!session.turnInFlight && this.pendingParentNotices.has(session.threadId)) {
      this.scheduleParentWakeup(session.threadId);
    }
  }

  private handleExited(session: ActiveThread, reason?: string): void {
    this.clearStepYieldTimer(session);
    if (this.active.get(session.threadId) === session) {
      this.active.delete(session.threadId);
    }
    const wasInFlight = session.turnInFlight;
    if (wasInFlight && session.turnText.trim().length > 0) {
      this.flushTextSegment(session);
      this.persistAssistant(session, session.turnText);
    }
    const finishedTurnSeq = session.currentTurnSeq;
    const notifySpec = session.notifyParentForTurn;
    const now = Date.now();
    const elapsedMs =
      session.turnStartedAt !== null ? Math.max(0, now - session.turnStartedAt) : null;
    const detail = reason
      ? `Harness process exited: ${reason}`
      : "Harness process exited unexpectedly.";

    session.turnInFlight = false;
    session.currentTool = null;
    session.turnStartedAt = null;
    session.notifyParentForTurn = null;
    session.stopRequestedByParent = false;

    if (wasInFlight) {
      this.store.markThreadTurnEnded(session.threadId, {
        status: "interrupted",
        lastError: detail,
        endedAt: now,
      });
    }

    this.rejectWaiters(session, new AnvaError("runtime_exited", detail, 502));
    if (wasInFlight && notifySpec) {
      const clipped = clipText(session.turnText, PREVIEW_CHAR_CAP);
      this.enqueueParentNotice({
        parentThreadId: notifySpec.parentThreadId,
        childThreadId: session.threadId,
        childAgentSlug: session.agentSlug,
        harness: session.harness,
        status: "interrupted",
        turnSeq: finishedTurnSeq,
        elapsedMs,
        replyPreview: clipped.content,
        replyTruncated: clipped.truncated,
        error: detail,
      });
    }
  }

  private rejectWaiters(session: ActiveThread, error: Error): void {
    const queuedWaiters = session.queuedEntries
      .splice(0, session.queuedEntries.length)
      .map((entry) => entry.waiter)
      .filter((w): w is TurnWaiter => w !== null);
    const all = [
      ...session.currentWaiters.splice(0, session.currentWaiters.length),
      ...queuedWaiters,
    ];
    for (const w of all) {
      w.reject(error);
    }
  }

  private enqueueParentNotice(notice: ChildCompletionNotice): void {
    const existing = this.pendingParentNotices.get(notice.parentThreadId);
    if (existing) {
      existing.push(notice);
    } else {
      this.pendingParentNotices.set(notice.parentThreadId, [notice]);
    }
    this.scheduleParentWakeup(notice.parentThreadId);
  }

  private scheduleParentWakeup(parentThreadId: string): void {
    queueMicrotask(() => {
      void this.flushParentNotices(parentThreadId);
    });
  }

  private async flushParentNotices(parentThreadId: string): Promise<void> {
    if (this.flushingParents.has(parentThreadId)) {
      return;
    }
    const op = this.lifecycle.get(parentThreadId);
    if (op?.kind === "opening") {
      await op.promise.catch(() => {});
    } else if (op?.kind === "closing") {
      await op.done.catch(() => {});
    }
    if (this.isThreadBusy(parentThreadId)) {
      return;
    }
    const notices = this.pendingParentNotices.get(parentThreadId);
    if (!notices || notices.length === 0) {
      return;
    }
    this.pendingParentNotices.delete(parentThreadId);

    const parentThread = this.store.getThread(parentThreadId);
    if (!parentThread) {
      return;
    }

    this.flushingParents.add(parentThreadId);
    try {
      const runningSiblings = this.store.listRunningChildThreads(parentThreadId);
      const hasChannelRoute = Boolean(this.store.getChannelRouteByThread(parentThreadId));
      const prompt = formatChildNotificationsPrompt(notices, runningSiblings, hasChannelRoute);
      const res = await this.ask({
        threadId: parentThreadId,
        prompt,
      });
      if (!res.async && !res.steered) {
        await this.onBackgroundReply?.({
          threadId: parentThreadId,
          agentSlug: parentThread.agentSlug,
          reply: res.reply,
        }).catch(() => {});
      }
    } catch (error) {
      if (error instanceof AnvaError && error.code === "thread_busy") {
        const queued = this.pendingParentNotices.get(parentThreadId);
        this.pendingParentNotices.set(parentThreadId, queued ? [...notices, ...queued] : notices);
      }
      // Child completion wakeup errors do not crash the daemon; state remains queryable via thread status.
    } finally {
      this.flushingParents.delete(parentThreadId);
      if (this.pendingParentNotices.has(parentThreadId) && !this.isThreadBusy(parentThreadId)) {
        this.scheduleParentWakeup(parentThreadId);
      }
    }
  }

  private async evictIdleSessions(): Promise<void> {
    const now = Date.now();
    for (const [threadId, session] of this.active.entries()) {
      if (this.isThreadBusy(threadId)) {
        continue;
      }
      if (now - session.lastActivityAt >= this.idleTtlMs) {
        await this.closeSession(session);
      }
    }
  }
}
