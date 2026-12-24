import { homedir } from "node:os";
import { join } from "node:path";
import {
  createPiRuntime,
  createRuntimeRegistry,
  defaultRuntimes,
  ModelConfirmationError,
  UnsupportedOptionError,
  type DeliverWhen,
  type Event,
  type FailureClass,
  type PlacementRequest,
  type Runtime,
  type RuntimeRegistry,
  type Session,
  type SessionOptions,
  type TurnOutcome,
} from "@botiverse/oar";
import { AnvaError } from "../errors.ts";

export type HarnessFailure = FailureClass | "not_installed";

export type HarnessAuthState =
  | { readonly kind: "signed_in"; readonly account?: string; readonly plan?: string }
  | { readonly kind: "signed_out"; readonly detail?: string }
  | { readonly kind: "unknown" };

export interface HarnessUsageWindow {
  readonly label: string;
  readonly usedRatio: number;
  readonly resetsAt?: string;
}

export interface HarnessUsageSnapshot {
  readonly rateLimited: boolean;
  readonly plan?: string;
  readonly windows: readonly HarnessUsageWindow[];
}

export interface HarnessStatus {
  readonly id: string;
  readonly name: string;
  readonly installed: boolean;
  readonly version?: string;
  readonly noEnv: boolean;
  readonly auth: HarnessAuthState;
  readonly usage?: HarnessUsageSnapshot;
}

export interface HarnessModel {
  readonly id: string;
  readonly name: string;
  readonly isDefault?: boolean;
  readonly disabledReason?: string;
  readonly effortLevels?: readonly string[];
  readonly defaultEffort?: string;
  readonly effortUnavailableReason?: string;
}

export type HarnessModelList =
  | { readonly kind: "ok"; readonly models: readonly HarnessModel[] }
  | { readonly kind: "unauthenticated"; readonly detail?: string }
  | { readonly kind: "unsupported"; readonly reason: string };

export interface HarnessOpenOptions {
  readonly harness: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly cwd: string;
  readonly resume?: string | null;
  readonly appendSystemPrompt?: string;
  readonly env: Readonly<Record<string, string>>;
}

export type HarnessResumeAppendBehavior = "immediate" | "next_compaction" | "omit";
export type HarnessCompactionOutcome = "completed" | "aborted" | "failed";

export interface HarnessTurnEnd {
  readonly kind: "completed" | "aborted" | "failed";
  readonly failure?: HarnessFailure;
  readonly reason?: string;
}

export interface HarnessSessionCallbacks {
  onTextDelta(text: string): void;
  onToolCallStarted?(toolName: string): void;
  onUsage?(): void;
  onCompactionEnded?(outcome: HarnessCompactionOutcome): void;
  onTurnEnded(outcome: HarnessTurnEnd): void;
  onExited(reason?: string): void;
}

export type HarnessDeliverWhen = Extract<DeliverWhen, "now" | "after_turn">;
export type HarnessDeliverLanded = "prompted" | "steered" | "queued";

export interface HarnessContextUsage {
  readonly tokens: number | null;
  readonly contextWindow: number | null;
  readonly percent: number | null;
}

export type HarnessManualCompaction =
  | { readonly kind: "supported"; readonly activeTurn: "reject" | "queue" }
  | { readonly kind: "unsupported"; readonly reason: string };

export type HarnessCompactResult =
  | { readonly kind: "completed" }
  | { readonly kind: "aborted" }
  | { readonly kind: "unsupported"; readonly reason: string }
  | { readonly kind: "failed"; readonly code: string; readonly reason: string };

export interface HarnessInputImage {
  readonly path: string;
  readonly mediaType?: string;
}

export interface HarnessSessionHandle {
  readonly id: string;
  readonly noAppendSystemPrompt?: boolean;
  readonly supportsImages: boolean;
  deliver(
    text: string,
    inputId: string,
    images?: readonly HarnessInputImage[],
    deliverWhen?: HarnessDeliverWhen,
  ): Promise<HarnessDeliverLanded>;
  abort(): Promise<void>;
  compact?(): Promise<HarnessCompactResult>;
  dispose(): Promise<void>;
  contextUsage(): HarnessContextUsage | null;
  activeModel(): string | null;
  activeEffort?(): string | null;
  isRunning(): boolean;
}

export interface HarnessAdapter {
  has(harnessId: string): boolean;
  refusesEnv(harnessId: string): boolean;
  manualCompaction?(harnessId: string): HarnessManualCompaction | undefined;
  resumeAppendBehavior?(harnessId: string): HarnessResumeAppendBehavior;
  catalog(): Promise<HarnessStatus[]>;
  probe(harnessId: string): Promise<HarnessStatus>;
  models(harnessId: string, cwd?: string): Promise<HarnessModelList>;
  open(
    options: HarnessOpenOptions,
    callbacks: HarnessSessionCallbacks,
  ): Promise<HarnessSessionHandle>;
}

const PROBE_TIMEOUT_MS = 15_000;
const RESUME_OMIT_APPEND_RUNTIMES = new Set(["grok", "factory"]);

// OAR leaves `resumedSessionOptions` omitted for unmeasured runtimes; default to
// "immediate" for compatibility unless OAR declares "next_compaction" or the
// runtime explicitly rejects appendSystemPrompt on resume.
function resolveResumeAppendBehavior(runtime: Runtime): HarnessResumeAppendBehavior {
  if (RESUME_OMIT_APPEND_RUNTIMES.has(runtime.id)) {
    return "omit";
  }
  const provided = runtime.resumedSessionOptions?.appendSystemPrompt?.provided;
  return provided === "next_compaction" ? "next_compaction" : "immediate";
}

function selectRuntime(runtime: Runtime): Runtime {
  return runtime.execution === "process" ? runtime.withPlacement("isolated") : runtime;
}

function mapTurnOutcome(outcome: TurnOutcome): HarnessTurnEnd {
  if (outcome.kind === "completed") {
    return { kind: "completed" };
  }
  if (outcome.kind === "aborted") {
    return { kind: "aborted" };
  }
  return {
    kind: "failed",
    failure: outcome.failure,
    reason: outcome.reason,
  };
}

function extractVersion(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  return /\d+(?:\.\d+)+/.exec(raw)?.[0] ?? raw;
}

function piAgentDir(): string {
  return (
    process.env.OAR_PI_AGENT_DIR ??
    process.env.PI_CODING_AGENT_DIR ??
    join(homedir(), ".pi", "agent")
  );
}

export function normalizeUsageWindowLabel(label: string): string {
  const cleaned = label
    .trim()
    .replace(/(?:^|\s+)remaining$/iu, "")
    .trim();
  return cleaned || "Limit";
}

export function formatRemainingPercent(usedRatio: number): number {
  const clamped = Math.min(1, Math.max(0, usedRatio));
  return Math.min(100, Math.max(0, Math.round((1 - clamped) * 100)));
}

function createLocalPiRuntime(): Runtime {
  const base = createPiRuntime({ execution: "subprocess", command: "pi" });
  const wrap = (runtime: Runtime): Runtime => ({
    ...runtime,
    listModels: (installation, options = {}) =>
      runtime.listModels!(installation, {
        ...options,
        env: {
          OAR_PI_AGENT_DIR: piAgentDir(),
          ...options.env,
        },
      }),
    withPlacement: (placement: PlacementRequest) => wrap(runtime.withPlacement(placement)),
  });
  return wrap(base);
}

function createAnvaRuntimeRegistry(): RuntimeRegistry {
  const pi = createLocalPiRuntime();
  return createRuntimeRegistry(
    defaultRuntimes.list().map((runtime) => (runtime.id === "pi" ? pi : runtime)),
  );
}

export function createOarHarnessAdapter(
  registry: RuntimeRegistry = createAnvaRuntimeRegistry(),
): HarnessAdapter {
  const getRuntime = (harnessId: string): Runtime => {
    const rt = registry.get(harnessId);
    if (!rt) {
      throw new AnvaError(
        "harness_unknown",
        `Unknown harness "${harnessId}". Run "anva harnesses" to inspect available harnesses.`,
        400,
      );
    }
    return selectRuntime(rt);
  };

  const probeAuth = async (
    runtime: Runtime,
    installation: NonNullable<Awaited<ReturnType<NonNullable<Runtime["installation"]>>>>,
  ): Promise<HarnessAuthState> => {
    if (installation.kind !== "available" || !runtime.authStatus) {
      return { kind: "unknown" };
    }
    const auth = await runtime
      .authStatus(installation, { timeoutMs: PROBE_TIMEOUT_MS })
      .catch(() => undefined);
    if (auth?.kind === "logged_in") {
      const account = auth.account?.email ?? auth.account?.method;
      return {
        kind: "signed_in",
        ...(account ? { account } : {}),
        ...(auth.account?.plan ? { plan: auth.account.plan } : {}),
      };
    }
    if (auth?.kind === "logged_out") {
      return {
        kind: "signed_out",
        ...(auth.detail ? { detail: auth.detail } : {}),
      };
    }
    return { kind: "unknown" };
  };

  const probeUsage = async (
    runtime: Runtime,
    installation: NonNullable<Awaited<ReturnType<NonNullable<Runtime["installation"]>>>>,
  ): Promise<HarnessUsageSnapshot | undefined> => {
    if (installation.kind !== "available" || !runtime.accountUsage) {
      return undefined;
    }
    const usage = await runtime
      .accountUsage(installation, { timeoutMs: PROBE_TIMEOUT_MS, limitResetDetails: false })
      .catch(() => undefined);
    if (usage?.kind !== "available") {
      return undefined;
    }
    return {
      rateLimited: usage.rateLimited,
      ...(usage.plan ? { plan: usage.plan } : {}),
      windows: usage.windows.map((w) => ({
        label: normalizeUsageWindowLabel(w.label),
        usedRatio: Math.min(1, Math.max(0, w.usedRatio)),
        ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
      })),
    };
  };

  const probeRuntime = async (runtime: Runtime): Promise<HarnessStatus> => {
    const snapshot = await runtime.installation?.().catch(() => undefined);
    const installed = snapshot?.kind === "available";
    const version =
      snapshot?.kind === "available" && snapshot.via === "executable"
        ? extractVersion(snapshot.version)
        : undefined;
    const [auth, usage] =
      snapshot?.kind === "available"
        ? await Promise.all([probeAuth(runtime, snapshot), probeUsage(runtime, snapshot)])
        : [{ kind: "unknown" } as const, undefined];
    return {
      id: runtime.id,
      name: runtime.brand.name,
      installed,
      ...(version ? { version } : {}),
      noEnv: "env" in (runtime.refusedSessionOptions ?? {}),
      auth,
      ...(usage ? { usage } : {}),
    };
  };

  return {
    has(harnessId: string): boolean {
      return registry.get(harnessId) !== undefined;
    },

    refusesEnv(harnessId: string): boolean {
      const rt = registry.get(harnessId);
      return rt ? "env" in (rt.refusedSessionOptions ?? {}) : false;
    },

    manualCompaction(harnessId: string): HarnessManualCompaction | undefined {
      return registry.get(harnessId)?.manualCompaction;
    },

    resumeAppendBehavior(harnessId: string): HarnessResumeAppendBehavior {
      const rt = registry.get(harnessId);
      return rt ? resolveResumeAppendBehavior(rt) : "immediate";
    },

    async catalog(): Promise<HarnessStatus[]> {
      const runtimes = registry.list().map(selectRuntime);
      return Promise.all(runtimes.map((runtime) => probeRuntime(runtime)));
    },

    async probe(harnessId: string): Promise<HarnessStatus> {
      return probeRuntime(getRuntime(harnessId));
    },

    async models(harnessId: string, cwd?: string): Promise<HarnessModelList> {
      const runtime = getRuntime(harnessId);
      const snapshot = await runtime.installation?.();
      if (snapshot?.kind !== "available") {
        throw new AnvaError(
          "harness_not_installed",
          `Harness "${harnessId}" is not installed on this machine.`,
          400,
        );
      }
      if (!runtime.listModels) {
        return { kind: "unsupported", reason: `${harnessId} does not expose a model list.` };
      }
      const res = await runtime.listModels(snapshot, { cwd, timeoutMs: PROBE_TIMEOUT_MS });
      if (res.kind === "unauthenticated") {
        return { kind: "unauthenticated", ...(res.detail ? { detail: res.detail } : {}) };
      }
      if (res.kind === "unsupported") {
        return { kind: "unsupported", reason: res.reason };
      }
      return {
        kind: "ok",
        models: res.models.map((m) => ({
          id: m.id,
          name: m.displayName ?? m.id,
          ...(m.default ? { isDefault: true } : {}),
          ...(m.disabled ? { disabledReason: m.disabled.reason } : {}),
          ...(m.effortLevels && m.effortLevels.length > 0 ? { effortLevels: m.effortLevels } : {}),
          ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
          ...(m.effortUnavailableReason
            ? { effortUnavailableReason: m.effortUnavailableReason }
            : {}),
        })),
      };
    },

    async open(
      options: HarnessOpenOptions,
      callbacks: HarnessSessionCallbacks,
    ): Promise<HarnessSessionHandle> {
      const runtime = getRuntime(options.harness);
      const snapshot = await runtime.installation?.();
      if (snapshot?.kind !== "available") {
        throw new AnvaError(
          "harness_not_installed",
          `Harness "${options.harness}" is not installed on this machine.`,
          400,
        );
      }

      const refused = runtime.refusedSessionOptions ?? {};
      if ("env" in refused) {
        throw new AnvaError(
          "harness_unsupported",
          `Harness "${options.harness}" does not support custom environment variables, which Anva requires.`,
          400,
        );
      }
      const canAppendPrompt = !("appendSystemPrompt" in refused);
      const omitAppendOnResume =
        Boolean(options.resume) && resolveResumeAppendBehavior(runtime) === "omit";

      const sessionOptions: SessionOptions = {
        cwd: options.cwd,
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
        ...(options.resume ? { resume: options.resume } : {}),
        ...(canAppendPrompt && !omitAppendOnResume && options.appendSystemPrompt
          ? { appendSystemPrompt: options.appendSystemPrompt }
          : {}),
        ...(Object.keys(options.env).length > 0 ? { env: options.env } : {}),
      };

      let session: Session;
      try {
        session = await runtime.session(snapshot, sessionOptions);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (error instanceof UnsupportedOptionError) {
          const code =
            error.option === "effort"
              ? "effort_not_supported"
              : error.option === "model"
                ? "model_not_supported"
                : "unsupported_option";
          throw new AnvaError(code, `${detail} Adjust or reset with "/effort" or "/model".`, 400);
        }
        if (error instanceof ModelConfirmationError) {
          throw new AnvaError(
            "model_not_supported",
            `${detail} Adjust or reset with "/model" or "/effort".`,
            400,
          );
        }
        if (options.resume) {
          throw new AnvaError(
            "session_resume_failed",
            `Failed to resume native session "${options.resume}" (${detail}). Start a new thread with "anva ask --agent <slug> ...".`,
            409,
          );
        }
        throw new AnvaError("harness_open_failed", detail, 502);
      }

      let disposed = false;
      const unsubscribe = session.events((event: Event) => {
        if (disposed) {
          return;
        }
        switch (event.kind) {
          case "text_delta":
            callbacks.onTextDelta(event.text);
            break;
          case "tool_call_started": {
            const name =
              event.server && event.toolName
                ? `${event.server}/${event.toolName}`
                : (event.toolName ?? event.tool);
            callbacks.onToolCallStarted?.(name);
            break;
          }
          case "usage":
            callbacks.onUsage?.();
            break;
          case "compaction_ended":
            if (event.agentPath.length === 0) {
              callbacks.onCompactionEnded?.(event.outcome);
            }
            break;
          case "turn_ended":
            callbacks.onTurnEnded(mapTurnOutcome(event.outcome));
            break;
          case "exited":
            callbacks.onExited(event.reason);
            break;
          default:
            break;
        }
      });

      return {
        id: session.id,
        noAppendSystemPrompt: !canAppendPrompt,
        supportsImages: session.capabilities.images,

        async deliver(
          text: string,
          inputId: string,
          images?: readonly HarnessInputImage[],
          deliverWhen: HarnessDeliverWhen = "now",
        ): Promise<HarnessDeliverLanded> {
          const attachImages =
            session.capabilities.images && images && images.length > 0 ? images : undefined;
          const res = await session.deliver(text, {
            when: deliverWhen,
            inputId,
            ...(attachImages ? { images: attachImages } : {}),
          });
          if (res.landed === "rejected") {
            throw new AnvaError(
              res.failure ?? "deliver_rejected",
              res.reason || `Harness rejected input (${res.code}).`,
              409,
            );
          }
          return res.landed;
        },

        async abort(): Promise<void> {
          await session.abort();
        },

        async compact(): Promise<HarnessCompactResult> {
          if (!session.compact) {
            const declared = runtime.manualCompaction;
            return {
              kind: "unsupported",
              reason:
                declared?.kind === "unsupported"
                  ? declared.reason
                  : `Harness "${options.harness}" does not support manual compaction.`,
            };
          }
          const outcome = await session.compact();
          if (outcome.kind === "completed") {
            return { kind: "completed" };
          }
          if (outcome.kind === "aborted") {
            return { kind: "aborted" };
          }
          return {
            kind: "failed",
            code: outcome.code,
            reason: outcome.reason,
          };
        },

        async dispose(): Promise<void> {
          if (disposed) {
            return;
          }
          disposed = true;
          unsubscribe();
          await session.dispose();
        },

        contextUsage(): HarnessContextUsage | null {
          return session.contextUsage().value;
        },

        activeModel(): string | null {
          return session.model().value;
        },

        activeEffort(): string | null {
          return session.effort().value;
        },

        isRunning(): boolean {
          return session.status().value.kind === "running";
        },
      };
    },
  };
}
