import { AnvaError } from "./errors.ts";

export type LogFieldValue = string | number | boolean | null | undefined;
export type LogFields = Readonly<Record<string, LogFieldValue>>;

export interface AnvaLogger {
  error(event: string, error?: unknown, fields?: LogFields): void;
}

export interface StderrLoggerOptions {
  readonly write?: (line: string) => void;
  readonly now?: () => Date;
}

const HTTP_TELEGRAM_BOT_TOKEN_RE = /(https?:\/\/[^\s"'?#]*\/(?:file\/)?bot)[^/\s"'?#]+/gi;
const PATH_TELEGRAM_BOT_TOKEN_RE = /(\/(?:file\/)?bot)\d+:[A-Za-z0-9_-]+/gi;
const BEARER_TOKEN_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

const RESERVED_KEYS = new Set(["ts", "level", "event"]);

export function redactSecrets(text: string): string {
  return text
    .replace(HTTP_TELEGRAM_BOT_TOKEN_RE, "$1[REDACTED]")
    .replace(PATH_TELEGRAM_BOT_TOKEN_RE, "$1[REDACTED]")
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]");
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function summarizeCause(cause: unknown): string {
  if (cause instanceof Error) {
    const code =
      "code" in cause && typeof cause.code === "string" && cause.code ? `${cause.code}: ` : "";
    return redactSecrets(`${code}${cause.message || cause.name}`);
  }
  return redactSecrets(typeof cause === "string" ? cause : safeStringify(cause));
}

function extractErrorFields(error: unknown): Record<string, unknown> {
  if (error === undefined) {
    return {};
  }
  if (error instanceof AnvaError) {
    return {
      error: redactSecrets(error.next || error.message),
      code: error.code,
      status: error.status,
    };
  }
  if (error instanceof Error) {
    const out: Record<string, unknown> = {
      error: redactSecrets(error.message || error.name),
    };
    if (error.name && error.name !== "Error") {
      out.errorName = error.name;
    }
    if ("code" in error && typeof error.code === "string" && error.code) {
      out.code = error.code;
    }
    if ("status" in error && typeof error.status === "number") {
      out.status = error.status;
    }
    if ("errorCode" in error && typeof error.errorCode === "number") {
      out.errorCode = error.errorCode;
    }
    if ("retryAfterSec" in error && typeof error.retryAfterSec === "number") {
      out.retryAfterSec = error.retryAfterSec;
    }
    if ("cause" in error && error.cause !== undefined) {
      out.cause = summarizeCause(error.cause);
    }
    const isStructuredApiError =
      error.name === "TelegramApiError" ||
      ("errorCode" in error && typeof error.errorCode === "number");
    if (!isStructuredApiError && error.stack) {
      out.stack = redactSecrets(error.stack);
    }
    return out;
  }
  return {
    error: redactSecrets(typeof error === "string" ? error : safeStringify(error)),
  };
}

export function formatErrorLogLine(
  event: string,
  error?: unknown,
  fields?: LogFields,
  now?: () => Date,
): string {
  const record: Record<string, unknown> = {
    ts: (now?.() ?? new Date()).toISOString(),
    level: "error",
    event,
  };
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || RESERVED_KEYS.has(key)) {
        continue;
      }
      record[key] = typeof value === "string" ? redactSecrets(value) : value;
    }
  }
  Object.assign(record, extractErrorFields(error));
  return JSON.stringify(record);
}

export function createStderrLogger(options: StderrLoggerOptions = {}): AnvaLogger {
  const write =
    options.write ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  return {
    error(event: string, error?: unknown, fields?: LogFields): void {
      try {
        write(formatErrorLogLine(event, error, fields, options.now));
      } catch {
        // Logging must never crash the daemon.
      }
    },
  };
}
