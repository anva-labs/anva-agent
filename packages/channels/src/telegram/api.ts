import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";

const DEFAULT_API_BASE = "https://api.telegram.org";
const TELEGRAM_PHOTO_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const TELEGRAM_MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_FILE_TIMEOUT_MS = 120_000;
const POLL_TIMEOUT_BUFFER_MS = 15_000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_AFTER_SEC = 30;

export interface TelegramUser {
  readonly id: number;
  readonly is_bot: boolean;
  readonly first_name: string;
  readonly username?: string;
}

export interface TelegramChat {
  readonly id: number;
  readonly type: "private" | "group" | "supergroup" | "channel";
  readonly username?: string;
  readonly first_name?: string;
}

export interface TelegramPhotoSize {
  readonly file_id: string;
  readonly width: number;
  readonly height: number;
  readonly file_size?: number;
}

export interface TelegramDocument {
  readonly file_id: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

export interface TelegramMediaItem {
  readonly file_id: string;
  readonly file_name?: string;
  readonly mime_type?: string;
  readonly file_size?: number;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly message_thread_id?: number;
  readonly media_group_id?: string;
  readonly from?: TelegramUser;
  readonly chat: TelegramChat;
  readonly date: number;
  readonly text?: string;
  readonly caption?: string;
  readonly photo?: readonly TelegramPhotoSize[];
  readonly animation?: TelegramMediaItem;
  readonly document?: TelegramDocument;
  readonly audio?: TelegramMediaItem;
  readonly voice?: TelegramMediaItem;
  readonly video?: TelegramMediaItem;
  readonly reply_to_message?: TelegramMessage;
  readonly quote?: { readonly text?: string; readonly rich_texts?: readonly unknown[] };
  readonly rich_message?: { readonly blocks?: readonly unknown[] };
  readonly forum_topic_created?: object;
  readonly forum_topic_edited?: object;
  readonly forum_topic_closed?: object;
  readonly forum_topic_reopened?: object;
  readonly general_forum_topic_hidden?: object;
  readonly general_forum_topic_unhidden?: object;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage;
}

export interface TelegramFile {
  readonly file_id: string;
  readonly file_size?: number;
  readonly file_path?: string;
}

export interface TelegramBotCommand {
  readonly command: string;
  readonly description: string;
}

interface TelegramResponse<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly error_code?: number;
  readonly description?: string;
  readonly parameters?: {
    readonly retry_after?: number;
  };
}

export class TelegramApiError extends Error {
  readonly status: number;
  readonly errorCode?: number;
  readonly retryAfterSec?: number;

  constructor(message: string, status: number, errorCode?: number, retryAfterSec?: number) {
    super(message);
    this.name = "TelegramApiError";
    this.status = status;
    this.errorCode = errorCode;
    this.retryAfterSec = retryAfterSec;
  }
}

export interface TelegramApiOptions {
  readonly token: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly fileTimeoutMs?: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function toThreadIdParam(externalThreadId: string | undefined): number | undefined {
  if (!externalThreadId) {
    return undefined;
  }
  const parsed = Number(externalThreadId);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export class TelegramApi {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly fileTimeoutMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: TelegramApiOptions) {
    this.token = options.token;
    this.baseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fileTimeoutMs = options.fileTimeoutMs ?? DEFAULT_FILE_TIMEOUT_MS;
    this.sleep = options.sleep ?? defaultSleep;
  }

  private endpoint(method: string): string {
    return `${this.baseUrl}/bot${this.token}/${method}`;
  }

  private async withRateLimitRetry<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        const retryable =
          error instanceof TelegramApiError &&
          error.status === 429 &&
          error.retryAfterSec !== undefined &&
          error.retryAfterSec >= 0 &&
          error.retryAfterSec <= MAX_RETRY_AFTER_SEC &&
          attempt < MAX_RATE_LIMIT_RETRIES;
        if (!retryable) {
          throw error;
        }
        await this.sleep(error.retryAfterSec! * 1000, signal);
      }
    }
  }

  private callJson<T>(
    method: string,
    body?: Record<string, unknown>,
    options?: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly retryOnRateLimit?: boolean;
    },
  ): Promise<T> {
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
    const execute = async (): Promise<T> => {
      const response = await this.fetchImpl(this.endpoint(method), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
        signal: combineSignals(timeoutMs, options?.signal),
      });
      return this.unwrap<T>(response);
    };
    return options?.retryOnRateLimit === false
      ? execute()
      : this.withRateLimitRetry(execute, options?.signal);
  }

  private callMultipart<T>(method: string, form: FormData): Promise<T> {
    return this.withRateLimitRetry(async () => {
      const response = await this.fetchImpl(this.endpoint(method), {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(this.fileTimeoutMs),
      });
      return this.unwrap<T>(response);
    });
  }

  private async unwrap<T>(response: Response): Promise<T> {
    let payload: TelegramResponse<T>;
    try {
      payload = (await response.json()) as TelegramResponse<T>;
    } catch {
      throw new TelegramApiError(
        `Telegram API returned HTTP ${response.status} with non-JSON body.`,
        response.status,
      );
    }

    if (!response.ok || !payload.ok || payload.result === undefined) {
      throw new TelegramApiError(
        payload.description ?? `Telegram API error (HTTP ${response.status}).`,
        response.status,
        payload.error_code,
        payload.parameters?.retry_after,
      );
    }
    return payload.result;
  }

  getMe(): Promise<TelegramUser> {
    return this.callJson<TelegramUser>("getMe");
  }

  getUpdates(options: {
    readonly offset?: number;
    readonly timeoutSec?: number;
    readonly signal?: AbortSignal;
  }): Promise<TelegramUpdate[]> {
    const timeoutSec = options.timeoutSec ?? 30;
    return this.callJson<TelegramUpdate[]>(
      "getUpdates",
      {
        ...(options.offset !== undefined ? { offset: options.offset } : {}),
        timeout: timeoutSec,
        allowed_updates: ["message"],
      },
      {
        signal: options.signal,
        timeoutMs: timeoutSec * 1000 + POLL_TIMEOUT_BUFFER_MS,
        retryOnRateLimit: false,
      },
    );
  }

  async sendChatAction(params: {
    readonly chatId: string;
    readonly messageThreadId?: string;
    readonly action?: "typing";
  }): Promise<void> {
    const threadNum = toThreadIdParam(params.messageThreadId);
    await this.callJson<boolean>("sendChatAction", {
      chat_id: params.chatId,
      action: params.action ?? "typing",
      ...(threadNum !== undefined ? { message_thread_id: threadNum } : {}),
    });
  }

  sendMessage(params: {
    readonly chatId: string;
    readonly messageThreadId?: string;
    readonly text: string;
    readonly disableNotification?: boolean;
  }): Promise<TelegramMessage> {
    const threadNum = toThreadIdParam(params.messageThreadId);
    return this.callJson<TelegramMessage>("sendMessage", {
      chat_id: params.chatId,
      text: params.text,
      ...(threadNum !== undefined ? { message_thread_id: threadNum } : {}),
      ...(params.disableNotification ? { disable_notification: true } : {}),
    });
  }

  sendRichMessage(params: {
    readonly chatId: string;
    readonly messageThreadId?: string;
    readonly markdown: string;
  }): Promise<TelegramMessage> {
    const threadNum = toThreadIdParam(params.messageThreadId);
    return this.callJson<TelegramMessage>("sendRichMessage", {
      chat_id: params.chatId,
      rich_message: { markdown: params.markdown },
      ...(threadNum !== undefined ? { message_thread_id: threadNum } : {}),
    });
  }

  async editMessageText(params: {
    readonly chatId: string;
    readonly messageId: string | number;
    readonly text: string;
  }): Promise<void> {
    try {
      await this.callJson<TelegramMessage | boolean>("editMessageText", {
        chat_id: params.chatId,
        message_id: Number(params.messageId),
        text: params.text,
      });
    } catch (error) {
      if (
        error instanceof TelegramApiError &&
        error.message.toLowerCase().includes("message is not modified")
      ) {
        return;
      }
      throw error;
    }
  }

  async sendSmartFile(params: {
    readonly chatId: string;
    readonly messageThreadId?: string;
    readonly filePath: string;
    readonly caption?: string;
  }): Promise<TelegramMessage> {
    const bytes = readFileSync(params.filePath);
    const fileName = basename(params.filePath);
    const ext = extname(fileName).toLowerCase();
    const isPhoto = TELEGRAM_PHOTO_EXTS.has(ext) && bytes.byteLength <= TELEGRAM_MAX_PHOTO_BYTES;

    const form = new FormData();
    form.set("chat_id", params.chatId);
    const threadNum = toThreadIdParam(params.messageThreadId);
    if (threadNum !== undefined) {
      form.set("message_thread_id", String(threadNum));
    }
    if (params.caption) {
      form.set("caption", params.caption);
    }

    const field = isPhoto ? "photo" : "document";
    form.set(field, new Blob([bytes]), fileName);
    return this.callMultipart<TelegramMessage>(isPhoto ? "sendPhoto" : "sendDocument", form);
  }

  getFile(fileId: string): Promise<TelegramFile> {
    return this.callJson<TelegramFile>("getFile", { file_id: fileId });
  }

  async downloadFile(remoteFilePath: string, destPath: string): Promise<string> {
    const cleaned = remoteFilePath.replace(/^\/+/, "");
    const url = `${this.baseUrl}/file/bot${this.token}/${cleaned}`;
    const response = await this.fetchImpl(url, {
      signal: AbortSignal.timeout(this.fileTimeoutMs),
    });
    if (!response.ok) {
      throw new TelegramApiError(
        `Failed to download Telegram file "${cleaned}" (HTTP ${response.status}).`,
        response.status,
      );
    }
    const buf = Buffer.from(await response.arrayBuffer());
    mkdirSync(dirname(destPath), { recursive: true });
    writeFileSync(destPath, buf);
    return destPath;
  }

  async setMyCommands(commands: readonly TelegramBotCommand[]): Promise<void> {
    await this.callJson<boolean>("setMyCommands", { commands });
  }

  async setMessageReaction(params: {
    readonly chatId: string;
    readonly messageId: string | number;
    readonly emoji?: string | null;
  }): Promise<void> {
    await this.callJson<boolean>("setMessageReaction", {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      reaction: params.emoji ? [{ type: "emoji", emoji: params.emoji }] : [],
    });
  }

  async editForumTopic(params: {
    readonly chatId: string;
    readonly messageThreadId: string;
    readonly name: string;
  }): Promise<void> {
    const threadNum = toThreadIdParam(params.messageThreadId);
    if (threadNum === undefined) {
      return;
    }
    const cleaned = params.name
      .replace(/[\r\n]+/g, " ")
      .trim()
      .slice(0, 128);
    if (!cleaned) {
      return;
    }
    await this.callJson<boolean>("editForumTopic", {
      chat_id: params.chatId,
      message_thread_id: threadNum,
      name: cleaned,
    });
  }
}
