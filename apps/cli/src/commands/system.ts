import { createChannelRouter } from "@anva/channels";
import {
  AnvaError,
  type AskResult,
  createAnvaApp,
  createStderrLogger,
  formatRemainingPercent,
  type HarnessStatus,
  type RuntimeInfoFile,
  validateSlug,
} from "@anva/core";
import { defineCommand } from "citty";
import { apiRequest, emitResult, getCliRuntime, resolveConnection } from "../context.ts";

export const startCommand = defineCommand({
  meta: {
    name: "start",
    description: "Start the Anva headless daemon",
  },
  args: {
    host: { type: "string", description: "Bind address (default 127.0.0.1)" },
    port: { type: "string", description: "Port to listen on (default 3721)" },
  },
  async run({ args }) {
    const rt = getCliRuntime();
    const host = args.host ?? rt.env.ANVA_HOST ?? "127.0.0.1";
    const portRaw = args.port ?? rt.env.ANVA_PORT ?? "3721";
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      rt.writeErr(`error: invalid_port\nnext: Port "${portRaw}" must be 0-65535.`);
      rt.setExitCode(1);
      return;
    }

    const logger = createStderrLogger({ write: (line) => rt.writeErr(line) });
    const app = createAnvaApp({
      home: rt.env.ANVA_HOME?.trim() || undefined,
      host,
      port,
      logger,
      channels: (ctx) =>
        createChannelRouter(ctx, {
          onError: (error, context) => {
            const { event, ...fields } = context ?? { event: "channel.error" };
            logger.error(event, error, fields);
          },
        }),
    });

    let shuttingDown = false;
    const onUnhandledRejection = (reason: unknown) => {
      logger.error("process.unhandled_rejection", reason);
    };
    const onUncaughtException = (error: Error) => {
      logger.error("process.uncaught_exception", error);
      if (shuttingDown) {
        process.exit(1);
      }
      shuttingDown = true;
      void app
        .stop()
        .catch((stopError) => logger.error("daemon.stop_failed", stopError))
        .finally(() => process.exit(1));
    };

    process.on("unhandledRejection", onUnhandledRejection);
    process.on("uncaughtException", onUncaughtException);

    let info: RuntimeInfoFile;
    try {
      info = await app.start();
    } catch (error) {
      process.off("unhandledRejection", onUnhandledRejection);
      process.off("uncaughtException", onUncaughtException);
      logger.error("daemon.start_failed", error, { host, port });
      rt.setExitCode(1);
      return;
    }
    rt.writeOut(`Anva daemon listening at ${info.url} (home: ${app.paths.home})`);

    const shutdown = async () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      process.off("unhandledRejection", onUnhandledRejection);
      process.off("uncaughtException", onUncaughtException);
      try {
        await app.stop();
      } catch (error) {
        logger.error("daemon.stop_failed", error);
        process.exit(1);
      }
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
  },
});

export const harnessesCommand = defineCommand({
  meta: {
    name: "harnesses",
    description: "List installed harnesses, auth status, and usage limits",
  },
  args: {
    json: { type: "boolean", description: "Print structured JSON output" },
  },
  async run({ args }) {
    const conn = resolveConnection(getCliRuntime().env);
    const res = await apiRequest<{ readonly harnesses: HarnessStatus[] }>(
      conn,
      "GET",
      "/v1/harnesses",
    );
    const lines = res.harnesses.map((h) => {
      const state = h.installed ? `installed${h.version ? ` (${h.version})` : ""}` : "missing";
      const auth =
        h.auth.kind === "signed_in"
          ? `signed_in${h.auth.account ? ` (${h.auth.account})` : ""}`
          : h.auth.kind;
      const usage = h.usage?.windows
        .map((w) => `${w.label}: ${formatRemainingPercent(w.usedRatio)}% left`)
        .join(", ");
      return `${h.id}\t${state}\tauth=${auth}${h.noEnv ? "\tnoEnv" : ""}${usage ? `\tusage=[${usage}]` : ""}`;
    });
    emitResult(args.json, res, lines.length > 0 ? lines.join("\n") : "(no harnesses)");
  },
});

export const askCommand = defineCommand({
  meta: {
    name: "ask",
    description: "Send a prompt to an agent or continue an existing thread",
  },
  args: {
    prompt: { type: "positional", description: "Complete prompt", required: true },
    agent: { type: "string", description: "Agent slug when starting a new thread" },
    thread: { type: "string", description: "Existing thread ID to continue" },
    parent: {
      type: "string",
      description: "Parent thread ID (defaults to ANVA_THREAD_ID inside a session)",
    },
    harness: { type: "string", description: "Override harness when starting a new thread" },
    model: { type: "string", description: "Override or switch model on current harness" },
    effort: {
      type: "string",
      description: "Override or switch reasoning effort on current thread (use default to reset)",
    },
    wait: {
      type: "boolean",
      description: "Wait for the reply instead of returning after dispatch",
    },
    notify: {
      type: "boolean",
      description:
        "Notify the parent on completion (default when a parent is set and not waiting; use --no-notify to disable)",
    },
    json: { type: "boolean", description: "Print structured JSON output" },
  },
  async run({ args, cmd }) {
    const rt = getCliRuntime();
    const usage =
      'Usage: anva ask [--agent <slug> | --thread <id>] "<prompt>" [--harness <h>] [--model <m>] [--effort <e>] [--wait] [--no-notify]';

    const unknownOption = Object.keys(args).find(
      (key) => key !== "_" && !Object.hasOwn(cmd.args ?? {}, key),
    );
    if (unknownOption) {
      throw new AnvaError("invalid_args", `Unknown option "${unknownOption}". ${usage}`);
    }

    if (args.agent !== undefined) {
      if (!args.agent.trim() || args.agent.trimStart().startsWith("-")) {
        throw new AnvaError("invalid_args", "--agent requires a non-empty agent slug.");
      }
      validateSlug(args.agent.trim());
    }
    if (
      args.thread !== undefined &&
      (!args.thread.trim() || args.thread.trimStart().startsWith("-"))
    ) {
      throw new AnvaError("invalid_args", "--thread requires a non-empty thread ID.");
    }
    if (args.agent !== undefined && args.thread !== undefined) {
      throw new AnvaError(
        "invalid_args",
        "--agent and --thread cannot be used together. Use --agent <slug> to start a new thread or --thread <id> to continue an existing one.",
      );
    }
    const threadId = args.thread;

    const positionals = args._;
    if (positionals.length !== 1) {
      throw new AnvaError("invalid_args", usage);
    }
    const prompt = args.prompt.trim();
    if (!prompt) {
      throw new AnvaError("invalid_args", usage);
    }

    const agentSlug =
      threadId === undefined ? (args.agent?.trim() ?? rt.env.ANVA_AGENT_SLUG?.trim()) : undefined;
    if (threadId === undefined && !agentSlug) {
      throw new AnvaError(
        "agent_required",
        'Specify --agent <slug> for a new thread or --thread <id> to continue one: anva ask --agent <slug> "<prompt>"',
      );
    }

    const explicitParent = args.parent?.trim();
    const envParent = rt.env.ANVA_THREAD_ID?.trim();
    const parentThreadId =
      explicitParent ||
      (threadId !== undefined
        ? envParent && envParent !== threadId
          ? envParent
          : undefined
        : envParent) ||
      undefined;

    if (args.wait && args.notify === true) {
      throw new AnvaError("invalid_args", "--wait and --notify cannot be used together.");
    }
    if (args.notify === true && !parentThreadId) {
      throw new AnvaError(
        "invalid_args",
        "--notify requires an active session (ANVA_THREAD_ID) or --parent <thread_id>.",
      );
    }

    const conn = resolveConnection(rt.env);

    const effort =
      args.effort === undefined
        ? undefined
        : args.effort === "default" || args.effort === "reset"
          ? null
          : args.effort;

    const res = await apiRequest<AskResult>(conn, "POST", "/v1/ask", {
      ...(agentSlug ? { agent: agentSlug } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(parentThreadId ? { parentThreadId } : {}),
      ...(args.notify !== undefined ? { notifyParent: args.notify } : {}),
      prompt,
      ...(args.harness ? { harness: args.harness } : {}),
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(args.wait ? { wait: true } : {}),
    });

    if (res.async) {
      const action = threadId === undefined ? "Started thread" : "Sent to thread";
      const notifyParent = parentThreadId && args.notify !== false;
      const status =
        "queued" in res ? `Queued prompt for thread ${res.threadId}` : `${action} ${res.threadId}`;
      const details = "turnSeq" in res ? [`turn #${res.turnSeq}`] : [];
      if (notifyParent) {
        details.push("will notify parent");
      }
      emitResult(args.json, res, details.length > 0 ? `${status} (${details.join(", ")})` : status);
      return;
    }
    emitResult(args.json, res, `[thread=${res.threadId}]\n${res.reply}`);
  },
});

const dbRebuildFtsCommand = defineCommand({
  meta: {
    name: "rebuild-fts",
    description: "Rebuild the SQLite FTS5 search index",
  },
  args: {
    json: { type: "boolean", description: "Print structured JSON output" },
  },
  async run({ args }) {
    const conn = resolveConnection(getCliRuntime().env);
    const res = await apiRequest<{ readonly ok: boolean }>(conn, "POST", "/v1/db/rebuild-fts");
    emitResult(args.json, res, "Rebuilt FTS5 search index.");
  },
});

export const dbCommand = defineCommand({
  meta: {
    name: "db",
    description: "Database maintenance commands",
  },
  subCommands: {
    "rebuild-fts": dbRebuildFtsCommand,
  },
});
