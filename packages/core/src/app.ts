import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { createApiApp } from "./api/server.ts";
import type { ChannelBridge, ChannelBridgeFactory } from "./channels/types.ts";
import { createOarHarnessAdapter, type HarnessAdapter } from "./harness/oar-adapter.ts";
import type { AnvaLogger } from "./logger.ts";
import { type AnvaPaths, resolveAnvaPaths } from "./paths.ts";
import { isSilentReply } from "./prompts.ts";
import { AutomationEngine } from "./runtime/automation-engine.ts";
import { HistoryIndex } from "./runtime/history-index.ts";
import { ThreadManager } from "./runtime/thread-manager.ts";
import { AnvaStore } from "./store/db.ts";
import { ANVA_VERSION } from "./version.ts";

export interface RuntimeInfoFile {
  readonly pid: number;
  readonly url: string;
  readonly token: string;
}

export interface RestartNoticeFile {
  readonly threadId: string;
  readonly requestedAt: number;
}

export const RESTART_NOTICE_TTL_MS = 5 * 60_000;

export function writeRestartNotice(noticePath: string, notice: RestartNoticeFile): void {
  const dir = dirname(noticePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.restart-notice.tmp.${process.pid}.${Date.now()}`);
  writeFileSync(tmp, `${JSON.stringify(notice, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, noticePath);
}

export function consumeRestartNotice(
  noticePath: string,
  nowMs: number = Date.now(),
  ttlMs: number = RESTART_NOTICE_TTL_MS,
): RestartNoticeFile | null {
  if (!existsSync(noticePath)) {
    return null;
  }
  let raw: string;
  try {
    raw = readFileSync(noticePath, "utf8");
  } catch {
    rmSync(noticePath, { force: true });
    return null;
  }
  rmSync(noticePath, { force: true });
  try {
    const parsed = JSON.parse(raw) as Partial<RestartNoticeFile>;
    if (
      typeof parsed.threadId !== "string" ||
      !parsed.threadId.trim() ||
      typeof parsed.requestedAt !== "number" ||
      !Number.isFinite(parsed.requestedAt)
    ) {
      return null;
    }
    if (nowMs - parsed.requestedAt > ttlMs) {
      return null;
    }
    return { threadId: parsed.threadId.trim(), requestedAt: parsed.requestedAt };
  } catch {
    return null;
  }
}

export interface CreateAnvaAppOptions {
  readonly home?: string;
  readonly host?: string;
  readonly port?: number;
  readonly idleTtlMs?: number;
  readonly automationPollMs?: number;
  readonly harness?: HarnessAdapter;
  readonly channels?: ChannelBridgeFactory;
  readonly token?: string;
  readonly logger?: AnvaLogger;
}

export interface AnvaApp {
  readonly paths: AnvaPaths;
  readonly store: AnvaStore;
  readonly harness: HarnessAdapter;
  readonly history: HistoryIndex;
  readonly threads: ThreadManager;
  readonly channels: ChannelBridge | null;
  readonly automations: AutomationEngine;
  readonly url: string;
  readonly token: string;
  start(): Promise<RuntimeInfoFile>;
  stop(): Promise<void>;
}

function writeRuntimeFile(runtimePath: string, data: RuntimeInfoFile): void {
  const tmp = join(
    runtimePath.slice(0, runtimePath.lastIndexOf("/")),
    `.runtime.tmp.${process.pid}.${Date.now()}`,
  );
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, runtimePath);
}

function removeOwnRuntimeFile(runtimePath: string): void {
  if (!existsSync(runtimePath)) {
    return;
  }
  try {
    const parsed = JSON.parse(readFileSync(runtimePath, "utf8")) as Partial<RuntimeInfoFile>;
    if (parsed.pid === process.pid) {
      rmSync(runtimePath, { force: true });
    }
  } catch {
    rmSync(runtimePath, { force: true });
  }
}

export function createAnvaApp(options: CreateAnvaAppOptions = {}): AnvaApp {
  const paths = resolveAnvaPaths(options.home);
  mkdirSync(paths.home, { recursive: true });
  mkdirSync(paths.logsDir, { recursive: true });
  mkdirSync(paths.agentsDir, { recursive: true });

  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 3721;
  const token = options.token ?? randomBytes(32).toString("hex");

  const store = new AnvaStore(paths.db);
  const harness = options.harness ?? createOarHarnessAdapter();
  const history = new HistoryIndex(store);
  const logger = options.logger;

  let currentUrl = `http://${host}:${requestedPort}`;
  let channels: ChannelBridge | null = null;

  const threads = new ThreadManager({
    store,
    harness,
    paths,
    logger,
    idleTtlMs:
      options.idleTtlMs ??
      (process.env.ANVA_IDLE_TTL_MS ? Number(process.env.ANVA_IDLE_TTL_MS) : undefined),
    getApiConfig: () => ({ url: currentUrl, token }),
    onBackgroundReply: async ({ threadId, agentSlug, reply }) => {
      const trimmed = reply.trim();
      if (!trimmed || isSilentReply(trimmed)) {
        return;
      }
      if (!channels || !store.getChannelRouteByThread(threadId)) {
        return;
      }
      try {
        await channels.send({
          agentSlug,
          target: threadId,
          text: trimmed,
          sourceThreadId: threadId,
        });
      } catch (error) {
        logger?.error("app.background_reply_failed", error, {
          threadId,
          agentSlug,
        });
      }
    },
  });

  const rawChannels = options.channels
    ? options.channels({ store, harness, threads, paths, logger })
    : null;
  channels = rawChannels
    ? {
        ...rawChannels,
        async send(input) {
          const sent = await rawChannels.send(input);
          if (sent.messageIds.length > 0) {
            const route = store.getChannelRoute(
              sent.connectionId,
              sent.externalChatId,
              sent.externalThreadId,
            );
            if (route && route.threadId !== input.sourceThreadId) {
              const text = input.text?.trim() ?? "";
              const fileTag = input.filePath ? `[file: ${basename(input.filePath)}]` : "";
              const excerpt = [text, fileTag].filter(Boolean).join(" ");
              if (excerpt) {
                const origin =
                  input.sourceLabel ??
                  (input.sourceThreadId ? `thread=${input.sourceThreadId}` : "channel-send");
                threads.noteBackgroundDelivery(route.threadId, { origin, excerpt });
              }
            }
          }
          return sent;
        },
      }
    : null;

  const automations = new AutomationEngine({
    store,
    threads,
    paths,
    logger,
    pollIntervalMs: options.automationPollMs,
    getApiConfig: () => ({ url: currentUrl, token }),
    getChannels: () => channels,
  });

  const hono = createApiApp({
    store,
    harness,
    paths,
    history,
    threads,
    channels,
    automations,
    token,
    logger,
  });

  let server: ServerType | undefined;
  let stopped = false;

  return {
    paths,
    store,
    harness,
    history,
    threads,
    channels,
    automations,
    get url() {
      return currentUrl;
    },
    token,

    async start(): Promise<RuntimeInfoFile> {
      if (server) {
        return { pid: process.pid, url: currentUrl, token };
      }
      server = await new Promise<ServerType>((resolve, reject) => {
        const srv = serve(
          {
            fetch: hono.fetch,
            hostname: host,
            port: requestedPort,
          },
          (info: AddressInfo) => {
            currentUrl = `http://${host}:${info.port}`;
            resolve(srv);
          },
        );
        if ("requestTimeout" in srv) {
          srv.requestTimeout = 0;
        }
        srv.once("error", reject);
      });

      const runtimeInfo: RuntimeInfoFile = {
        pid: process.pid,
        url: currentUrl,
        token,
      };
      writeRuntimeFile(paths.runtime, runtimeInfo);
      threads.recoverStaleThreads();
      if (channels) {
        await channels.start();
      }
      const notice = consumeRestartNotice(paths.restartNotice);
      if (notice && channels) {
        const thread = store.getThread(notice.threadId);
        if (thread && store.getChannelRouteByThread(notice.threadId)) {
          await channels
            .send({
              agentSlug: thread.agentSlug,
              target: notice.threadId,
              text: `✅ Anva daemon restarted (pid=${process.pid}, v${ANVA_VERSION}).`,
            })
            .catch((error) => {
              logger?.error("app.restart_notice_failed", error, {
                threadId: notice.threadId,
                agentSlug: thread.agentSlug,
              });
            });
        }
      }
      automations.start();
      return runtimeInfo;
    },

    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;
      removeOwnRuntimeFile(paths.runtime);
      await automations.stop();
      if (channels) {
        await channels.stop();
      }
      await threads.shutdown();
      if (server) {
        const srv = server;
        server = undefined;
        await new Promise<void>((resolve) => {
          srv.close(() => resolve());
          if ("closeAllConnections" in srv && typeof srv.closeAllConnections === "function") {
            srv.closeAllConnections();
          }
        });
      }
      store.close();
    },
  };
}
