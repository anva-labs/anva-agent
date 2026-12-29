import { extname, join } from "node:path";
import type { LogFields, LogFieldValue } from "@anva/core";
import type {
  InboundAttachment,
  InboundMessage,
  LiveReplyHandle,
  OutboundTarget,
} from "../types.ts";
import { TelegramApi, TelegramApiError, type TelegramMessage } from "./api.ts";

export type InboundAuthDecision = "allow" | "paired" | "deny";

export interface ChannelErrorContext {
  readonly event: string;
  readonly [key: string]: LogFieldValue;
}

export interface TelegramChannelOptions {
  readonly connectionId: string;
  readonly token: string;
  readonly attachmentsDir: string;
  readonly pollTimeoutSec?: number;
  readonly typingIntervalMs?: number;
  readonly toolFlushThrottleMs?: number;
  readonly mediaGroupDebounceMs?: number;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly authorizeInbound?: (senderId: string, text: string) => InboundAuthDecision;
  readonly onMessage: (msg: InboundMessage) => void | Promise<void>;
  readonly onError?: (error: unknown, context?: ChannelErrorContext) => void;
}

const DEFAULT_TYPING_INTERVAL_MS = 4500;
const DEFAULT_TOOL_FLUSH_THROTTLE_MS = 500;
const DEFAULT_MEDIA_GROUP_DEBOUNCE_MS = 350;
const TELEGRAM_CAPTION_LIMIT = 1000;
const TELEGRAM_TOOL_TRACE_LIMIT = 3900;
const MAX_BACKOFF_MS = 30_000;

function isBenignTelegramError(error: unknown): boolean {
  if (!(error instanceof TelegramApiError)) {
    return false;
  }
  const msg = error.message.toLowerCase();
  return msg.includes("message is not modified") || msg.includes("topic_not_modified");
}

interface PendingMediaGroup {
  readonly items: InboundMessage[];
  pendingDownloads: number;
  timer: ReturnType<typeof setTimeout> | null;
}

function mergeMediaGroupMessages(items: readonly InboundMessage[]): InboundMessage {
  const sorted = [...items].sort((a, b) => Number(a.messageId) - Number(b.messageId));
  const first = sorted[0]!;
  const text = sorted
    .map((item) => item.text)
    .filter(Boolean)
    .join("\n\n");
  const attachments = sorted.flatMap((item) => item.attachments);
  const reply = sorted.find((item) => item.reply)?.reply;
  return {
    connectionId: first.connectionId,
    platform: first.platform,
    externalChatId: first.externalChatId,
    externalThreadId: first.externalThreadId,
    senderId: first.senderId,
    senderName: first.senderName,
    messageId: first.messageId,
    text,
    ...(reply ? { reply } : {}),
    attachments,
    receivedAt: first.receivedAt,
  };
}

function formatToolTrace(tools: readonly string[]): string {
  const joined = tools.join(" → ");
  const full = `🔧 ${joined}`;
  if (full.length <= TELEGRAM_TOOL_TRACE_LIMIT) {
    return full;
  }
  const prefix = "🔧 … → ";
  const sliceLen = Math.max(1, TELEGRAM_TOOL_TRACE_LIMIT - prefix.length);
  return `${prefix}${joined.slice(joined.length - sliceLen)}`;
}

function sanitizeFileName(raw: string): string {
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
  return safe || "file.bin";
}

function readRichText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(readRichText).join("");
  if (typeof value !== "object" || value === null) return "";

  const text = "text" in value ? value.text : undefined;
  const alternative = "alternative_text" in value ? value.alternative_text : undefined;
  const expression = "expression" in value ? value.expression : undefined;
  const rows =
    "cells" in value && Array.isArray(value.cells)
      ? value.cells.map((row: unknown) =>
          Array.isArray(row) ? row.map(readRichText).join(" | ") : "",
        )
      : [];
  return [
    readRichText(text ?? alternative ?? expression),
    "summary" in value ? readRichText(value.summary) : "",
    ...("blocks" in value && Array.isArray(value.blocks) ? value.blocks.map(readRichText) : []),
    ...("items" in value && Array.isArray(value.items) ? value.items.map(readRichText) : []),
    ...rows,
    "caption" in value ? readRichText(value.caption) : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function readRichQuoteText(value: readonly unknown[] | undefined): string {
  return value?.map(readRichText).filter(Boolean).join("\n") ?? "";
}

function isForumTopicService(msg: TelegramMessage): boolean {
  return Boolean(
    msg.forum_topic_created ??
    msg.forum_topic_edited ??
    msg.forum_topic_closed ??
    msg.forum_topic_reopened ??
    msg.general_forum_topic_hidden ??
    msg.general_forum_topic_unhidden,
  );
}

function describeReplyMedia(target: TelegramMessage): string[] {
  const media: string[] = [];
  if (target.photo?.length) media.push("photo");
  for (const kind of ["document", "audio", "voice", "video"] as const) {
    const item = target[kind];
    if (item && !(kind === "document" && target.animation)) {
      media.push(item.file_name ? `${kind} (${item.file_name})` : kind);
    }
  }
  return media;
}

function extractReply(msg: TelegramMessage): InboundMessage["reply"] {
  const original = msg.reply_to_message;
  if (original && isForumTopicService(original)) return undefined;

  const quote = msg.quote?.text?.trim() || readRichQuoteText(msg.quote?.rich_texts).trim();
  const text =
    original?.text?.trim() ||
    readRichText(original?.rich_message).trim() ||
    original?.caption?.trim();
  const media = original ? describeReplyMedia(original) : [];
  if (!quote && !text && !media.length) return undefined;
  return {
    ...(quote ? { quote } : {}),
    ...(text ? { text } : {}),
    ...(media.length ? { media } : {}),
  };
}

function extractRawAttachments(msg: TelegramMessage): InboundAttachment[] {
  const attachments: InboundAttachment[] = [];
  if (msg.photo && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    if (largest) {
      attachments.push({
        kind: "photo",
        fileId: largest.file_id,
        fileName: `photo-${msg.message_id}.jpg`,
        mimeType: "image/jpeg",
        fileSize: largest.file_size,
      });
    }
  }
  if (msg.document) {
    attachments.push({
      kind: "document",
      fileId: msg.document.file_id,
      fileName: msg.document.file_name ?? `doc-${msg.message_id}`,
      mimeType: msg.document.mime_type,
      fileSize: msg.document.file_size,
    });
  }
  if (msg.audio) {
    attachments.push({
      kind: "audio",
      fileId: msg.audio.file_id,
      fileName: msg.audio.file_name ?? `audio-${msg.message_id}.mp3`,
      mimeType: msg.audio.mime_type,
      fileSize: msg.audio.file_size,
    });
  }
  if (msg.voice) {
    attachments.push({
      kind: "voice",
      fileId: msg.voice.file_id,
      fileName: `voice-${msg.message_id}.ogg`,
      mimeType: msg.voice.mime_type ?? "audio/ogg",
      fileSize: msg.voice.file_size,
    });
  }
  if (msg.video) {
    attachments.push({
      kind: "video",
      fileId: msg.video.file_id,
      fileName: msg.video.file_name ?? `video-${msg.message_id}.mp4`,
      mimeType: msg.video.mime_type,
      fileSize: msg.video.file_size,
    });
  }
  return attachments;
}

export async function sendTelegramText(
  api: TelegramApi,
  target: OutboundTarget,
  text: string,
): Promise<string[]> {
  const msg = await api.sendRichMessage({
    chatId: target.externalChatId,
    messageThreadId: target.externalThreadId || undefined,
    markdown: text,
  });
  return [String(msg.message_id)];
}

export async function sendTelegramFile(
  api: TelegramApi,
  target: OutboundTarget,
  filePath: string,
  caption?: string,
): Promise<string[]> {
  const ids: string[] = [];
  const trimmedCaption = caption?.trim() ?? "";
  const inlineCaption =
    trimmedCaption.length > 0 && trimmedCaption.length <= TELEGRAM_CAPTION_LIMIT
      ? trimmedCaption
      : undefined;

  const sent = await api.sendSmartFile({
    chatId: target.externalChatId,
    messageThreadId: target.externalThreadId || undefined,
    filePath,
    caption: inlineCaption,
  });
  ids.push(String(sent.message_id));

  if (trimmedCaption && !inlineCaption) {
    const extraIds = await sendTelegramText(api, target, trimmedCaption);
    ids.push(...extraIds);
  }
  return ids;
}

export class TelegramChannel {
  readonly connectionId: string;
  readonly platform = "telegram" as const;
  readonly api: TelegramApi;

  private readonly attachmentsDir: string;
  private readonly pollTimeoutSec: number;
  private readonly typingIntervalMs: number;
  private readonly toolFlushThrottleMs: number;
  private readonly mediaGroupDebounceMs: number;
  private readonly authorizeInbound?: (senderId: string, text: string) => InboundAuthDecision;
  private readonly onMessage: (msg: InboundMessage) => void | Promise<void>;
  private readonly onError?: (error: unknown, context?: ChannelErrorContext) => void;

  private running = false;
  private pollAbort: AbortController | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffResolve: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;
  private nextOffset: number | undefined;
  private readonly pendingMediaGroups = new Map<string, PendingMediaGroup>();

  constructor(options: TelegramChannelOptions) {
    this.connectionId = options.connectionId;
    this.attachmentsDir = options.attachmentsDir;
    this.pollTimeoutSec = options.pollTimeoutSec ?? 30;
    this.typingIntervalMs = options.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
    this.toolFlushThrottleMs = options.toolFlushThrottleMs ?? DEFAULT_TOOL_FLUSH_THROTTLE_MS;
    this.mediaGroupDebounceMs = options.mediaGroupDebounceMs ?? DEFAULT_MEDIA_GROUP_DEBOUNCE_MS;
    this.authorizeInbound = options.authorizeInbound;
    this.onMessage = options.onMessage;
    this.onError = options.onError;
    this.api = new TelegramApi({
      token: options.token,
      apiBaseUrl: options.apiBaseUrl,
      fetchImpl: options.fetchImpl,
    });
  }

  start(): Promise<void> {
    if (this.running) {
      return Promise.resolve();
    }
    this.running = true;
    this.loopPromise = this.pollLoop();
    return Promise.resolve();
  }

  async stop(): Promise<void> {
    if (!this.running && !this.loopPromise) {
      return;
    }
    this.running = false;
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
    if (this.backoffResolve) {
      const wake = this.backoffResolve;
      this.backoffResolve = null;
      wake();
    }
    for (const group of this.pendingMediaGroups.values()) {
      if (group.timer) {
        clearTimeout(group.timer);
        group.timer = null;
      }
    }
    this.pendingMediaGroups.clear();
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
  }

  async beginLiveReply(
    target: OutboundTarget,
    inboundMessageId?: string,
  ): Promise<LiveReplyHandle> {
    if (inboundMessageId) {
      await this.api
        .setMessageReaction({
          chatId: target.externalChatId,
          messageId: inboundMessageId,
          emoji: "👀",
        })
        .catch(() => {});
    }

    const sendTyping = () =>
      this.api
        .sendChatAction({
          chatId: target.externalChatId,
          messageThreadId: target.externalThreadId || undefined,
          action: "typing",
        })
        .catch(() => {});

    await sendTyping();
    const typingTimer = setInterval(() => {
      void sendTyping();
    }, this.typingIntervalMs);
    typingTimer.unref();

    const toolCalls: string[] = [];
    let toolMessageId: string | null = null;
    let lastSentCount = 0;
    let toolFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let outboundChain: Promise<void> = Promise.resolve();
    let segmentSendFailed = false;

    const enqueueOutbound = <T>(task: () => Promise<T>): Promise<T> => {
      const result = outboundChain.then(task);
      outboundChain = result.then(
        () => {},
        () => {},
      );
      return result;
    };

    const sendToolUpdateNow = (): Promise<void> =>
      enqueueOutbound(async () => {
        if (toolCalls.length === 0 || toolCalls.length === lastSentCount) {
          return;
        }
        const text = formatToolTrace(toolCalls);
        lastSentCount = toolCalls.length;
        try {
          if (toolMessageId === null) {
            const sent = await this.api.sendMessage({
              chatId: target.externalChatId,
              messageThreadId: target.externalThreadId || undefined,
              text,
              disableNotification: true,
            });
            toolMessageId = String(sent.message_id);
          } else {
            await this.api.editMessageText({
              chatId: target.externalChatId,
              messageId: toolMessageId,
              text,
            });
          }
        } catch (error) {
          if (!isBenignTelegramError(error)) {
            this.reportError("telegram.tool_trace_failed", error, {
              chatId: target.externalChatId,
              ...(target.externalThreadId ? { externalThreadId: target.externalThreadId } : {}),
            });
          }
        }
      });

    const flushToolTrace = async (): Promise<void> => {
      if (toolFlushTimer) {
        clearTimeout(toolFlushTimer);
        toolFlushTimer = null;
      }
      await sendToolUpdateNow();
    };

    const clearReaction = async (): Promise<void> => {
      if (!inboundMessageId) {
        return;
      }
      await this.api
        .setMessageReaction({
          chatId: target.externalChatId,
          messageId: inboundMessageId,
          emoji: null,
        })
        .catch(() => {});
    };

    const finalize = async (text?: string): Promise<void> => {
      clearInterval(typingTimer);
      await flushToolTrace();
      if (text) {
        await enqueueOutbound(() => this.sendText(target, text));
      }
      await clearReaction();
    };

    return {
      sendTextSegment: (text: string) => {
        const trimmed = text.trim();
        if (!trimmed || segmentSendFailed) {
          return Promise.resolve(false);
        }
        return enqueueOutbound(async () => {
          if (segmentSendFailed) {
            return false;
          }
          try {
            await this.sendText(target, trimmed);
            return true;
          } catch (error) {
            segmentSendFailed = true;
            this.reportError("telegram.segment_send_failed", error, {
              chatId: target.externalChatId,
              ...(target.externalThreadId ? { externalThreadId: target.externalThreadId } : {}),
            });
            return false;
          }
        });
      },
      recordToolCall: (toolName: string) => {
        toolCalls.push(toolName);
        if (toolMessageId === null && toolCalls.length === 1) {
          void sendToolUpdateNow();
          return;
        }
        if (this.toolFlushThrottleMs <= 0) {
          void sendToolUpdateNow();
          return;
        }
        if (!toolFlushTimer) {
          toolFlushTimer = setTimeout(() => {
            toolFlushTimer = null;
            void sendToolUpdateNow();
          }, this.toolFlushThrottleMs);
          toolFlushTimer.unref();
        }
      },
      finish: (finalText: string) => finalize(finalText.trim() || undefined),
      fail: (errorText: string) => finalize(`⚠️ ${errorText}`),
    };
  }

  async sendText(target: OutboundTarget, text: string): Promise<string[]> {
    return sendTelegramText(this.api, target, text);
  }

  async reactMessage(
    target: OutboundTarget,
    messageId: string,
    emoji: string | null,
  ): Promise<void> {
    await this.api
      .setMessageReaction({
        chatId: target.externalChatId,
        messageId,
        emoji,
      })
      .catch(() => {});
  }

  async renameTopic(target: OutboundTarget, title: string, threadId?: string): Promise<void> {
    if (!target.externalThreadId) {
      return;
    }
    await this.api
      .editForumTopic({
        chatId: target.externalChatId,
        messageThreadId: target.externalThreadId,
        name: title,
      })
      .catch((error) => {
        if (!isBenignTelegramError(error)) {
          this.reportError("telegram.topic_rename_failed", error, {
            ...(threadId ? { threadId } : {}),
            chatId: target.externalChatId,
            externalThreadId: target.externalThreadId,
          });
        }
      });
  }

  async sendFile(target: OutboundTarget, filePath: string, caption?: string): Promise<string[]> {
    return sendTelegramFile(this.api, target, filePath, caption);
  }

  private reportError(event: string, error: unknown, fields?: LogFields): void {
    this.onError?.(error, {
      event,
      connectionId: this.connectionId,
      ...fields,
    });
  }

  private async pollLoop(): Promise<void> {
    let backoffMs = 1000;
    while (this.running) {
      const controller = new AbortController();
      this.pollAbort = controller;
      try {
        const updates = await this.api.getUpdates({
          offset: this.nextOffset,
          timeoutSec: this.pollTimeoutSec,
          signal: controller.signal,
        });
        this.pollAbort = null;
        backoffMs = 1000;

        for (const update of updates) {
          this.nextOffset = update.update_id + 1;
          if (update.message) {
            await this.handleUpdate(update.message);
          }
        }
      } catch (error) {
        this.pollAbort = null;
        if (!this.running) {
          break;
        }
        if (error instanceof Error && error.name === "AbortError") {
          continue;
        }
        this.reportError("telegram.poll_failed", error);
        const waitMs =
          error instanceof TelegramApiError && error.retryAfterSec
            ? error.retryAfterSec * 1000
            : backoffMs;
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        await this.sleepAbortable(waitMs);
      }
    }
  }

  private sleepAbortable(ms: number): Promise<void> {
    if (!this.running) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.backoffResolve = resolve;
      this.backoffTimer = setTimeout(() => {
        this.backoffTimer = null;
        this.backoffResolve = null;
        resolve();
      }, ms);
      this.backoffTimer.unref();
    });
  }

  private async dispatchInbound(inbound: InboundMessage): Promise<void> {
    try {
      await this.onMessage(inbound);
    } catch (error) {
      this.reportError("telegram.inbound_dispatch_failed", error, {
        chatId: inbound.externalChatId,
        ...(inbound.externalThreadId ? { externalThreadId: inbound.externalThreadId } : {}),
        messageId: inbound.messageId,
      });
    }
  }

  private flushMediaGroup(groupKey: string): void {
    const group = this.pendingMediaGroups.get(groupKey);
    if (!group || group.pendingDownloads > 0) {
      return;
    }
    if (group.timer) {
      clearTimeout(group.timer);
      group.timer = null;
    }
    this.pendingMediaGroups.delete(groupKey);
    if (!this.running || group.items.length === 0) {
      return;
    }
    const merged =
      group.items.length === 1 ? group.items[0]! : mergeMediaGroupMessages(group.items);
    void this.dispatchInbound(merged);
  }

  private async handleUpdate(msg: TelegramMessage | undefined): Promise<void> {
    if (!msg || msg.chat.type !== "private" || msg.from?.is_bot) {
      return;
    }

    const senderId = String(msg.from?.id ?? msg.chat.id);
    const rawText = (msg.text ?? msg.caption ?? "").trim();
    const decision = this.authorizeInbound?.(senderId, rawText) ?? "allow";
    if (decision === "deny") {
      return;
    }
    if (decision === "paired") {
      await this.sendText(
        {
          externalChatId: String(msg.chat.id),
          externalThreadId:
            msg.message_thread_id !== undefined ? String(msg.message_thread_id) : "",
        },
        "Paired! You can start chatting now.",
      );
      return;
    }

    const mediaGroupId = msg.media_group_id?.trim() || undefined;
    const externalThreadId =
      msg.message_thread_id !== undefined ? String(msg.message_thread_id) : "";
    const groupKey = mediaGroupId ? `${msg.chat.id}:${externalThreadId}:${mediaGroupId}` : null;
    let group: PendingMediaGroup | null = null;
    if (groupKey) {
      group = this.pendingMediaGroups.get(groupKey) ?? {
        items: [],
        pendingDownloads: 0,
        timer: null,
      };
      if (group.timer) {
        clearTimeout(group.timer);
        group.timer = null;
      }
      group.pendingDownloads += 1;
      this.pendingMediaGroups.set(groupKey, group);
    }

    try {
      const rawAttachments = extractRawAttachments(msg);
      const downloaded = await Promise.all(
        rawAttachments.map(async (att): Promise<InboundAttachment> => {
          try {
            const info = await this.api.getFile(att.fileId);
            if (!info.file_path) {
              return att;
            }
            const fallbackExt = extname(info.file_path);
            const baseName = sanitizeFileName(
              att.fileName ?? `${att.kind}-${att.fileId}${fallbackExt}`,
            );
            const destPath = join(this.attachmentsDir, `${msg.message_id}-${baseName}`);
            const localPath = await this.api.downloadFile(info.file_path, destPath);
            return { ...att, localPath };
          } catch (error) {
            this.reportError("telegram.attachment_download_failed", error, {
              chatId: String(msg.chat.id),
              ...(externalThreadId ? { externalThreadId } : {}),
              messageId: String(msg.message_id),
              fileId: att.fileId,
            });
            return att;
          }
        }),
      );

      if (!rawText && downloaded.length === 0) {
        return;
      }

      const inbound: InboundMessage = {
        connectionId: this.connectionId,
        platform: "telegram",
        externalChatId: String(msg.chat.id),
        externalThreadId,
        senderId,
        senderName: msg.from?.username ? `@${msg.from.username}` : msg.from?.first_name,
        messageId: String(msg.message_id),
        text: rawText,
        reply: extractReply(msg),
        attachments: downloaded,
        receivedAt: msg.date * 1000,
      };

      if (group) {
        group.items.push(inbound);
        return;
      }

      await this.dispatchInbound(inbound);
    } finally {
      if (group && groupKey) {
        group.pendingDownloads -= 1;
        if (group.pendingDownloads === 0) {
          if (group.items.length === 0) {
            this.pendingMediaGroups.delete(groupKey);
          } else if (this.running) {
            group.timer = setTimeout(() => {
              this.flushMediaGroup(groupKey);
            }, this.mediaGroupDebounceMs);
            group.timer.unref();
          }
        }
      }
    }
  }
}
