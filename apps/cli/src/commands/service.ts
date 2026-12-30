import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AnvaError,
  resolveAnvaPaths,
  writeRestartNotice,
  type RuntimeInfoFile,
  type ThreadRecord,
  type ThreadRuntimeStatus,
} from "@anva/core";
import { defineCommand } from "citty";
import { apiRequest, emitResult, getCliRuntime, resolveConnection } from "../context.ts";

export const LAUNCHD_LABEL = "dev.anva.daemon";
export const SYSTEMD_UNIT_NAME = "anva.service";

export interface ServiceSpec {
  readonly nodePath: string;
  readonly cliPath: string;
  readonly workingDir: string;
  readonly pathEnv: string;
  readonly anvaHome?: string;
  readonly idleTtlMs?: string;
  readonly host?: string;
  readonly port?: number;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}

type SupportedOs = "darwin" | "linux";

export function escapeSystemdEnvValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
}

export function escapeSystemdArg(arg: string): string {
  if (!/[\s"'\\%;$]/.test(arg)) {
    return arg;
  }
  return `"${escapeSystemdEnvValue(arg)}"`;
}

export function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildStartArgs(spec: ServiceSpec): string[] {
  const args = [spec.nodePath, spec.cliPath, "start"];
  if (spec.host) {
    args.push("--host", spec.host);
  }
  if (spec.port !== undefined) {
    args.push("--port", String(spec.port));
  }
  return args;
}

export function renderSystemdUnit(spec: ServiceSpec): string {
  const envLines = [`Environment="PATH=${escapeSystemdEnvValue(spec.pathEnv)}"`];
  if (spec.anvaHome) {
    envLines.push(`Environment="ANVA_HOME=${escapeSystemdEnvValue(spec.anvaHome)}"`);
  }
  if (spec.idleTtlMs) {
    envLines.push(`Environment="ANVA_IDLE_TTL_MS=${escapeSystemdEnvValue(spec.idleTtlMs)}"`);
  }

  const execStart = buildStartArgs(spec).map(escapeSystemdArg).join(" ");
  return [
    "[Unit]",
    "Description=Anva Personal Agent Daemon",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${spec.workingDir}`,
    ...envLines,
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function renderLaunchdPlist(spec: ServiceSpec): string {
  const argsXml = buildStartArgs(spec)
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");

  const envEntries: string[] = [
    `    <key>PATH</key>`,
    `    <string>${escapeXml(spec.pathEnv)}</string>`,
  ];
  if (spec.anvaHome) {
    envEntries.push(`    <key>ANVA_HOME</key>`, `    <string>${escapeXml(spec.anvaHome)}</string>`);
  }
  if (spec.idleTtlMs) {
    envEntries.push(
      `    <key>ANVA_IDLE_TTL_MS</key>`,
      `    <string>${escapeXml(spec.idleTtlMs)}</string>`,
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${LAUNCHD_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argsXml,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(spec.workingDir)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...envEntries,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(spec.stdoutLogPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(spec.stderrLogPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function requireSupportedOs(): SupportedOs {
  if (process.platform === "darwin" || process.platform === "linux") {
    return process.platform;
  }
  throw new AnvaError(
    "service_unsupported_os",
    `anva service supports macOS (launchd) and Linux (systemd --user), not "${process.platform}".`,
    400,
  );
}

function resolveCliEntryPath(): string {
  try {
    return realpathSync(fileURLToPath(new URL("../main.js", import.meta.url)));
  } catch {
    return process.argv[1] ? resolve(process.argv[1]) : "anva";
  }
}

function resolveUnitPath(os: SupportedOs, env: NodeJS.ProcessEnv): string {
  if (os === "darwin") {
    return join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(configHome, "systemd", "user", SYSTEMD_UNIT_NAME);
}

function supervisorEnv(os: SupportedOs, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (os !== "linux") {
    return baseEnv;
  }
  if (baseEnv.XDG_RUNTIME_DIR?.trim()) {
    return baseEnv;
  }
  const uid = process.getuid?.();
  if (uid === undefined) {
    return baseEnv;
  }
  return { ...baseEnv, XDG_RUNTIME_DIR: `/run/user/${uid}` };
}

function launchdDomain(): string {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new AnvaError("service_unsupported_os", "Could not resolve POSIX user ID.", 400);
  }
  return `gui/${uid}`;
}

function launchdTarget(): string {
  return `${launchdDomain()}/${LAUNCHD_LABEL}`;
}

interface ExecOutput {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runExec(
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  allowFailure = false,
): ExecOutput {
  const res = spawnSync(cmd, args, { env, encoding: "utf8" });
  if (res.error) {
    throw new AnvaError(
      "service_command_failed",
      `Failed to execute "${cmd}": ${res.error.message}`,
      500,
    );
  }
  const status = res.status ?? 1;
  const stdout = (res.stdout ?? "").trim();
  const stderr = (res.stderr ?? "").trim();
  if (status !== 0 && !allowFailure) {
    const detail = stderr || stdout || `exit code ${status}`;
    throw new AnvaError(
      "service_command_failed",
      `${cmd} ${args.join(" ")} failed: ${detail}`,
      500,
    );
  }
  return { status, stdout, stderr };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function readRuntimeInfo(
  runtimePath: string,
): { readonly pid: number; readonly url: string } | null {
  if (!existsSync(runtimePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(runtimePath, "utf8")) as Partial<RuntimeInfoFile>;
    if (typeof parsed.pid === "number" && typeof parsed.url === "string") {
      return { pid: parsed.pid, url: parsed.url };
    }
  } catch {
    // Ignore stale or partially written runtime file.
  }
  return null;
}

function readTailLines(filePath: string, lines: number): string[] {
  if (!existsSync(filePath)) {
    return [];
  }
  const raw = readFileSync(filePath, "utf8").split(/\r?\n/);
  if (raw.at(-1) === "") {
    raw.pop();
  }
  return raw.slice(-lines);
}

const serviceInstallCommand = defineCommand({
  meta: {
    name: "install",
    description: "Install and start Anva as a background user service",
  },
  args: {
    host: { type: "string", description: "Bind address passed to anva start" },
    port: { type: "string", description: "Port passed to anva start" },
    json: { type: "boolean", description: "Print structured JSON output" },
  },
  run({ args }) {
    const rt = getCliRuntime();
    let port: number | undefined;
    if (args.port !== undefined) {
      port = Number(args.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new AnvaError("invalid_port", `Port "${args.port}" must be 0-65535.`);
      }
    }

    const os = requireSupportedOs();
    const env = supervisorEnv(os, rt.env);
    const paths = resolveAnvaPaths(rt.env.ANVA_HOME);
    mkdirSync(paths.logsDir, { recursive: true });

    const unitPath = resolveUnitPath(os, rt.env);
    mkdirSync(dirname(unitPath), { recursive: true });

    const spec: ServiceSpec = {
      nodePath: process.execPath,
      cliPath: resolveCliEntryPath(),
      workingDir: homedir(),
      pathEnv: rt.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      ...(rt.env.ANVA_HOME?.trim() ? { anvaHome: resolve(rt.env.ANVA_HOME.trim()) } : {}),
      ...(rt.env.ANVA_IDLE_TTL_MS?.trim() ? { idleTtlMs: rt.env.ANVA_IDLE_TTL_MS.trim() } : {}),
      ...(args.host?.trim() ? { host: args.host.trim() } : {}),
      ...(port !== undefined ? { port } : {}),
      stdoutLogPath: join(paths.logsDir, "daemon.stdout.log"),
      stderrLogPath: join(paths.logsDir, "daemon.stderr.log"),
    };

    if (os === "linux") {
      writeFileSync(unitPath, renderSystemdUnit(spec), "utf8");
      runExec("systemctl", ["--user", "daemon-reload"], env);
      runExec("systemctl", ["--user", "enable", SYSTEMD_UNIT_NAME], env);
      runExec("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME], env);
      const user = userInfo().username;
      const lingerOut = runExec(
        "loginctl",
        ["show-user", user, "-p", "Linger", "--value"],
        env,
        true,
      );
      const lingerEnabled = lingerOut.status === 0 && lingerOut.stdout === "yes";
      const result = {
        installed: true,
        supervisor: "systemd",
        unitPath,
        lingerEnabled,
      };
      const lines = [`Installed and started ${SYSTEMD_UNIT_NAME} at ${unitPath}`];
      if (!lingerEnabled) {
        lines.push(
          `Note: user linger is disabled. Enable it so Anva survives SSH logout/reboot: sudo loginctl enable-linger ${user}`,
        );
      }
      emitResult(args.json, result, lines.join("\n"));
      return;
    }

    writeFileSync(unitPath, renderLaunchdPlist(spec), "utf8");
    const domain = launchdDomain();
    const target = launchdTarget();
    runExec("launchctl", ["bootout", target], env, true);
    runExec("launchctl", ["bootstrap", domain, unitPath], env);
    runExec("launchctl", ["kickstart", "-k", target], env, true);
    emitResult(
      args.json,
      { installed: true, supervisor: "launchd", unitPath },
      `Installed and started ${LAUNCHD_LABEL} at ${unitPath}`,
    );
  },
});

const serviceUninstallCommand = defineCommand({
  meta: {
    name: "uninstall",
    description: "Stop and remove the background service registration (keeps ~/.anva data)",
  },
  args: {
    json: { type: "boolean", description: "Print structured JSON output" },
  },
  run({ args }) {
    const rt = getCliRuntime();
    const os = requireSupportedOs();
    const env = supervisorEnv(os, rt.env);
    const unitPath = resolveUnitPath(os, rt.env);

    const homePath = resolveAnvaPaths(rt.env.ANVA_HOME).home;
    const supervisor = os === "linux" ? "systemd" : "launchd";
    const unitLabel = os === "linux" ? SYSTEMD_UNIT_NAME : LAUNCHD_LABEL;
    if (os === "linux") {
      runExec("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME], env, true);
      rmSync(unitPath, { force: true });
      runExec("systemctl", ["--user", "daemon-reload"], env, true);
    } else {
      runExec("launchctl", ["bootout", launchdTarget()], env, true);
      rmSync(unitPath, { force: true });
    }
    emitResult(
      args.json,
      { uninstalled: true, supervisor, unitPath },
      `Uninstalled ${unitLabel} (data in ${homePath} kept).`,
    );
  },
});

function startLaunchd(env: NodeJS.ProcessEnv, unitPath: string, killFirst = false): void {
  const args = killFirst ? ["kickstart", "-k", launchdTarget()] : ["kickstart", launchdTarget()];
  const kicked = runExec("launchctl", args, env, true);
  if (kicked.status !== 0) {
    runExec("launchctl", ["bootstrap", launchdDomain(), unitPath], env);
  }
}

function emitServiceStatus(
  json: boolean | undefined,
  opts: {
    readonly os: SupportedOs;
    readonly supervisor: "systemd" | "launchd";
    readonly label: string;
    readonly unitPath: string;
    readonly installed: boolean;
    readonly running: boolean;
    readonly enabled?: boolean;
    readonly runtime: { readonly pid: number; readonly url: string } | null;
  },
): void {
  const data = {
    platform: opts.os,
    supervisor: opts.supervisor,
    unitPath: opts.unitPath,
    installed: opts.installed,
    running: opts.running,
    ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
    runtime: opts.runtime,
  };
  const summary = [
    `Supervisor: ${opts.supervisor} (${opts.label})`,
    `Installed: ${opts.installed ? `yes (${opts.unitPath})` : "no"}`,
    `Running: ${opts.running ? "yes" : "no"}`,
    ...(opts.runtime ? [`Daemon: pid=${opts.runtime.pid} url=${opts.runtime.url}`] : []),
  ].join("\n");
  emitResult(json, data, summary);
}

function requireInstalledUnit(os: SupportedOs, env: NodeJS.ProcessEnv): string {
  const unitPath = resolveUnitPath(os, env);
  if (!existsSync(unitPath)) {
    throw new AnvaError(
      "service_not_installed",
      'Background service is not installed. Run "anva service install" first.',
      400,
    );
  }
  return unitPath;
}

const serviceStartCommand = defineCommand({
  meta: { name: "start", description: "Start the installed background service" },
  args: { json: { type: "boolean", description: "Print structured JSON output" } },
  run({ args }) {
    const rt = getCliRuntime();
    const os = requireSupportedOs();
    const env = supervisorEnv(os, rt.env);
    const unitPath = requireInstalledUnit(os, rt.env);

    if (os === "linux") {
      runExec("systemctl", ["--user", "start", SYSTEMD_UNIT_NAME], env);
      emitResult(
        args.json,
        { started: true, supervisor: "systemd" },
        `Started ${SYSTEMD_UNIT_NAME}`,
      );
      return;
    }

    startLaunchd(env, unitPath);
    emitResult(args.json, { started: true, supervisor: "launchd" }, `Started ${LAUNCHD_LABEL}`);
  },
});

const serviceStopCommand = defineCommand({
  meta: { name: "stop", description: "Stop the installed background service" },
  args: { json: { type: "boolean", description: "Print structured JSON output" } },
  run({ args }) {
    const rt = getCliRuntime();
    const os = requireSupportedOs();
    const env = supervisorEnv(os, rt.env);
    requireInstalledUnit(os, rt.env);

    if (os === "linux") {
      runExec("systemctl", ["--user", "stop", SYSTEMD_UNIT_NAME], env);
      emitResult(
        args.json,
        { stopped: true, supervisor: "systemd" },
        `Stopped ${SYSTEMD_UNIT_NAME}`,
      );
      return;
    }

    runExec("launchctl", ["bootout", launchdTarget()], env, true);
    emitResult(args.json, { stopped: true, supervisor: "launchd" }, `Stopped ${LAUNCHD_LABEL}`);
  },
});

export interface RunningThreadSummary {
  readonly id: string;
  readonly agentSlug: string;
  readonly title: string;
}

export async function findOtherRunningThreads(
  env: NodeJS.ProcessEnv,
  excludeThreadId?: string,
): Promise<RunningThreadSummary[]> {
  let conn: { readonly url: string; readonly token: string };
  try {
    conn = resolveConnection(env);
  } catch {
    return [];
  }
  try {
    const res = await apiRequest<{
      readonly threads: Array<ThreadRecord & { readonly runtime?: ThreadRuntimeStatus }>;
    }>(conn, "GET", "/v1/threads?status=running&limit=200");
    return res.threads
      .filter((t) => {
        if (excludeThreadId && t.id === excludeThreadId) {
          return false;
        }
        return t.runtime?.running ?? t.status === "running";
      })
      .map((t) => ({
        id: t.id,
        agentSlug: t.agentSlug,
        title: t.title,
      }));
  } catch {
    return [];
  }
}

export const DEFAULT_SELF_RESTART_WAIT_TIMEOUT_SECONDS = 60;
export const WAIT_IDLE_POLL_INTERVAL_MS = 500;
export const POST_IDLE_GRACE_MS = 2000;

export type RestartSchedule =
  | { readonly mode: "immediate" }
  | { readonly mode: "delay"; readonly delaySeconds: number }
  | { readonly mode: "wait_idle"; readonly threadId: string; readonly timeoutSeconds: number };

export function resolveRestartSchedule(
  rawDelay: string | undefined,
  currentThreadId: string | undefined,
): RestartSchedule {
  if (rawDelay === undefined) {
    return currentThreadId
      ? {
          mode: "wait_idle",
          threadId: currentThreadId,
          timeoutSeconds: DEFAULT_SELF_RESTART_WAIT_TIMEOUT_SECONDS,
        }
      : { mode: "immediate" };
  }
  const parsed = Number(rawDelay);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 300) {
    throw new AnvaError("invalid_args", "--delay must be a number between 0 and 300 seconds.");
  }
  return parsed === 0 ? { mode: "immediate" } : { mode: "delay", delaySeconds: parsed };
}

export function buildWaitIdleRestartScript(): string {
  return [
    'import { spawnSync } from "node:child_process";',
    "const url = process.env.ANVA_RESTART_URL;",
    "const token = process.env.ANVA_RESTART_TOKEN;",
    "const threadId = process.env.ANVA_RESTART_THREAD_ID;",
    'const timeoutMs = Number(process.env.ANVA_RESTART_TIMEOUT_MS || "60000");',
    'const pollMs = Number(process.env.ANVA_RESTART_POLL_MS || "500");',
    'const graceMs = Number(process.env.ANVA_RESTART_GRACE_MS || "2000");',
    "const cmd = process.env.ANVA_RESTART_CMD;",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "const deadline = Date.now() + Math.max(0, timeoutMs);",
    "while (url && token && threadId && Date.now() < deadline) {",
    "  try {",
    "    const res = await fetch(`${url}/v1/threads/${encodeURIComponent(threadId)}`, {",
    "      headers: { authorization: `Bearer ${token}` },",
    "      signal: AbortSignal.timeout(3000),",
    "    });",
    "    if (!res.ok) {",
    "      break;",
    "    }",
    "    const data = await res.json();",
    '    const running = data?.thread?.runtime?.running ?? data?.thread?.status === "running";',
    "    if (!running) {",
    "      if (graceMs > 0) await sleep(graceMs);",
    "      break;",
    "    }",
    "  } catch {",
    "    break;",
    "  }",
    "  const remaining = deadline - Date.now();",
    "  if (remaining <= 0) break;",
    "  await sleep(Math.min(pollMs, remaining));",
    "}",
    "if (cmd) {",
    '  spawnSync("sh", ["-c", cmd], { env: process.env, stdio: "ignore" });',
    "}",
  ].join("\n");
}

function buildRestartShellCommand(os: SupportedOs, unitPath: string): string {
  return os === "linux"
    ? `systemctl --user restart ${SYSTEMD_UNIT_NAME}`
    : `(launchctl kickstart -k ${shellQuote(launchdTarget())} || launchctl bootstrap ${shellQuote(launchdDomain())} ${shellQuote(unitPath)})`;
}

const serviceRestartCommand = defineCommand({
  meta: {
    name: "restart",
    description:
      "Restart the installed background service (waits for the current agent turn to finish when run inside a thread)",
  },
  args: {
    delay: {
      type: "string",
      description:
        "Defer restart by a fixed N seconds in the background (0-300; overrides the default wait-for-idle behavior inside agent threads)",
    },
    force: {
      type: "boolean",
      description: "Restart even if other threads are currently running",
    },
    notify: {
      type: "boolean",
      description:
        "Notify the originating thread once restarted (default when ANVA_THREAD_ID is set; use --no-notify to disable)",
    },
    json: { type: "boolean", description: "Print structured JSON output" },
  },
  async run({ args }) {
    const rt = getCliRuntime();
    const currentThreadId = rt.env.ANVA_THREAD_ID?.trim() || undefined;
    const schedule = resolveRestartSchedule(args.delay, currentThreadId);
    if (!args.force) {
      const others = await findOtherRunningThreads(rt.env, currentThreadId);
      if (others.length > 0) {
        const list = others
          .map((t) => `${t.id} (${t.agentSlug}${t.title ? `: ${t.title}` : ""})`)
          .join(", ");
        throw new AnvaError(
          "service_busy",
          `Refusing to restart while ${others.length} other thread(s) are running: ${list}. Wait for them to finish or pass --force to interrupt them.`,
          409,
        );
      }
    }

    const os = requireSupportedOs();
    const env = supervisorEnv(os, rt.env);
    const unitPath = requireInstalledUnit(os, rt.env);
    const supervisor = os === "linux" ? "systemd" : "launchd";
    const paths = resolveAnvaPaths(rt.env.ANVA_HOME);
    const notifyThreadId = args.notify !== false ? currentThreadId : undefined;
    const writeNoticeIfNeeded = () => {
      if (notifyThreadId) {
        writeRestartNotice(paths.restartNotice, {
          threadId: notifyThreadId,
          requestedAt: Date.now(),
        });
      }
    };
    const notifySuffix = notifyThreadId ? ` Will notify thread ${notifyThreadId} once ready.` : "";
    const restartShellCmd = buildRestartShellCommand(os, unitPath);

    if (schedule.mode === "wait_idle") {
      let conn: { readonly url: string; readonly token: string } | null = null;
      try {
        conn = resolveConnection(rt.env);
      } catch {
        conn = null;
      }
      if (conn) {
        writeNoticeIfNeeded();
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", buildWaitIdleRestartScript()],
          {
            env: {
              ...env,
              ANVA_RESTART_URL: conn.url,
              ANVA_RESTART_TOKEN: conn.token,
              ANVA_RESTART_THREAD_ID: schedule.threadId,
              ANVA_RESTART_TIMEOUT_MS: String(schedule.timeoutSeconds * 1000),
              ANVA_RESTART_POLL_MS: String(WAIT_IDLE_POLL_INTERVAL_MS),
              ANVA_RESTART_GRACE_MS: String(POST_IDLE_GRACE_MS),
              ANVA_RESTART_CMD: restartShellCmd,
            },
            detached: true,
            stdio: "ignore",
          },
        );
        child.unref();
        emitResult(
          args.json,
          {
            scheduled: true,
            waitForThreadId: schedule.threadId,
            timeoutSeconds: schedule.timeoutSeconds,
            supervisor,
            ...(notifyThreadId ? { notifyThreadId } : {}),
          },
          `Scheduled ${supervisor} service restart after thread ${schedule.threadId} finishes (timeout ${schedule.timeoutSeconds}s).${notifySuffix}`,
        );
        return;
      }
    }

    if (schedule.mode === "delay") {
      writeNoticeIfNeeded();
      const cmd = `sleep ${schedule.delaySeconds} && ${restartShellCmd}`;
      const child = spawn("sh", ["-c", cmd], {
        env,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      emitResult(
        args.json,
        {
          scheduled: true,
          delaySeconds: schedule.delaySeconds,
          supervisor,
          ...(notifyThreadId ? { notifyThreadId } : {}),
        },
        `Scheduled ${supervisor} service restart in ${schedule.delaySeconds}s.${notifySuffix}`,
      );
      return;
    }

    writeNoticeIfNeeded();
    try {
      if (os === "linux") {
        runExec("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME], env);
        emitResult(
          args.json,
          { restarted: true, supervisor, ...(notifyThreadId ? { notifyThreadId } : {}) },
          `Restarted ${SYSTEMD_UNIT_NAME}.${notifySuffix}`,
        );
        return;
      }

      startLaunchd(env, unitPath, true);
      emitResult(
        args.json,
        { restarted: true, supervisor, ...(notifyThreadId ? { notifyThreadId } : {}) },
        `Restarted ${LAUNCHD_LABEL}.${notifySuffix}`,
      );
    } catch (error) {
      if (notifyThreadId) {
        rmSync(paths.restartNotice, { force: true });
      }
      throw error;
    }
  },
});

const serviceStatusCommand = defineCommand({
  meta: { name: "status", description: "Inspect background service registration and state" },
  args: { json: { type: "boolean", description: "Print structured JSON output" } },
  run({ args }) {
    const rt = getCliRuntime();
    const os = requireSupportedOs();
    const env = supervisorEnv(os, rt.env);
    const unitPath = resolveUnitPath(os, rt.env);
    const installed = existsSync(unitPath);
    const runtime = readRuntimeInfo(resolveAnvaPaths(rt.env.ANVA_HOME).runtime);

    if (os === "linux") {
      const active = installed
        ? runExec("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME], env, true)
        : { status: 1, stdout: "not-installed", stderr: "" };
      const enabled = installed
        ? runExec("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT_NAME], env, true)
        : { status: 1, stdout: "disabled", stderr: "" };
      emitServiceStatus(args.json, {
        os,
        supervisor: "systemd",
        label: SYSTEMD_UNIT_NAME,
        unitPath,
        installed,
        running: active.status === 0 && active.stdout === "active",
        enabled: enabled.status === 0 && enabled.stdout === "enabled",
        runtime,
      });
      return;
    }

    const printed = installed
      ? runExec("launchctl", ["print", launchdTarget()], env, true)
      : { status: 1, stdout: "", stderr: "" };
    emitServiceStatus(args.json, {
      os,
      supervisor: "launchd",
      label: LAUNCHD_LABEL,
      unitPath,
      installed,
      running: printed.status === 0 && /state = running/i.test(printed.stdout),
      runtime,
    });
  },
});

const serviceLogsCommand = defineCommand({
  meta: { name: "logs", description: "View background service logs" },
  args: {
    lines: { type: "string", description: "Number of recent lines (default 50)" },
    follow: { type: "boolean", alias: "f", description: "Stream live log output" },
  },
  run({ args }) {
    const rt = getCliRuntime();
    const lines = args.lines !== undefined ? Number(args.lines) : 50;
    if (!Number.isInteger(lines) || lines < 1 || lines > 5000) {
      throw new AnvaError("invalid_args", "--lines must be an integer between 1 and 5000.");
    }

    const os = requireSupportedOs();
    const env = supervisorEnv(os, rt.env);

    if (os === "linux") {
      if (args.follow) {
        spawnSync("journalctl", ["--user", "-u", SYSTEMD_UNIT_NAME, "-n", String(lines), "-f"], {
          env,
          stdio: "inherit",
        });
        return;
      }
      const res = runExec(
        "journalctl",
        ["--user", "-u", SYSTEMD_UNIT_NAME, "-n", String(lines), "--no-pager"],
        env,
        true,
      );
      rt.writeOut(res.stdout || res.stderr || "(no logs yet)");
      return;
    }

    const paths = resolveAnvaPaths(rt.env.ANVA_HOME);
    const stdoutLog = join(paths.logsDir, "daemon.stdout.log");
    const stderrLog = join(paths.logsDir, "daemon.stderr.log");
    if (args.follow) {
      const existing = [stdoutLog, stderrLog].filter((f) => existsSync(f));
      if (existing.length === 0) {
        rt.writeOut("(no log files yet)");
        return;
      }
      spawnSync("tail", ["-n", String(lines), "-f", ...existing], { env, stdio: "inherit" });
      return;
    }

    const sections: string[] = [];
    const outTail = readTailLines(stdoutLog, lines);
    if (outTail.length > 0) {
      sections.push(`=== ${stdoutLog} ===`, ...outTail);
    }
    const errTail = readTailLines(stderrLog, lines);
    if (errTail.length > 0) {
      sections.push(`=== ${stderrLog} ===`, ...errTail);
    }
    rt.writeOut(sections.length > 0 ? sections.join("\n") : "(no logs yet)");
  },
});

export const serviceCommand = defineCommand({
  meta: {
    name: "service",
    description: "Manage Anva background service (launchd / systemd --user)",
  },
  subCommands: {
    install: serviceInstallCommand,
    uninstall: serviceUninstallCommand,
    start: serviceStartCommand,
    stop: serviceStopCommand,
    restart: serviceRestartCommand,
    status: serviceStatusCommand,
    logs: serviceLogsCommand,
  },
});
