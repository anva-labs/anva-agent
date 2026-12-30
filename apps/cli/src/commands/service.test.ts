import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { runCli } from "../main.ts";
import {
  buildWaitIdleRestartScript,
  DEFAULT_SELF_RESTART_WAIT_TIMEOUT_SECONDS,
  findOtherRunningThreads,
  renderLaunchdPlist,
  renderSystemdUnit,
  resolveRestartSchedule,
} from "./service.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("anva service templates and CLI validation", () => {
  it("renders a systemd user unit with escaped env values and optional flags", () => {
    const unit = renderSystemdUnit({
      nodePath: "/opt/node/bin/node",
      cliPath: "/home/admin/anva/apps/cli/dist/main.js",
      workingDir: "/home/admin",
      pathEnv: '/home/admin/.local/bin:/usr/bin:"quoted"%s',
      anvaHome: "/home/admin/.anva",
      idleTtlMs: "900000",
      host: "127.0.0.1",
      port: 3721,
      stdoutLogPath: "/home/admin/.anva/logs/daemon.stdout.log",
      stderrLogPath: "/home/admin/.anva/logs/daemon.stderr.log",
    });

    expect(unit).toContain("Type=simple");
    expect(unit).toContain("WorkingDirectory=/home/admin");
    expect(unit).toContain('Environment="PATH=/home/admin/.local/bin:/usr/bin:\\"quoted\\"%%s"');
    expect(unit).toContain('Environment="ANVA_HOME=/home/admin/.anva"');
    expect(unit).toContain('Environment="ANVA_IDLE_TTL_MS=900000"');
    expect(unit).toContain(
      "ExecStart=/opt/node/bin/node /home/admin/anva/apps/cli/dist/main.js start --host 127.0.0.1 --port 3721",
    );
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("WantedBy=default.target");
  });

  it("renders a macOS launchd plist with XML escaping and log paths", () => {
    const plist = renderLaunchdPlist({
      nodePath: "/usr/local/bin/node",
      cliPath: "/Users/dev & test/anva/apps/cli/dist/main.js",
      workingDir: "/Users/dev & test",
      pathEnv: "/opt/homebrew/bin:/usr/bin",
      stdoutLogPath: "/Users/dev & test/.anva/logs/daemon.stdout.log",
      stderrLogPath: "/Users/dev & test/.anva/logs/daemon.stderr.log",
    });

    expect(plist).toContain("<string>dev.anva.daemon</string>");
    expect(plist).toContain("<string>/Users/dev &amp; test/anva/apps/cli/dist/main.js</string>");
    expect(plist).toContain("<string>start</string>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(plist).toContain("<string>/Users/dev &amp; test/.anva/logs/daemon.stdout.log</string>");
  });

  it("validates --delay and --port arguments cleanly", async () => {
    expect(resolveRestartSchedule(undefined, undefined)).toEqual({ mode: "immediate" });
    expect(resolveRestartSchedule(undefined, "th_123")).toEqual({
      mode: "wait_idle",
      threadId: "th_123",
      timeoutSeconds: DEFAULT_SELF_RESTART_WAIT_TIMEOUT_SECONDS,
    });
    expect(resolveRestartSchedule("0", "th_123")).toEqual({ mode: "immediate" });
    expect(resolveRestartSchedule("15", undefined)).toEqual({ mode: "delay", delaySeconds: 15 });
    expect(resolveRestartSchedule("15", "th_123")).toEqual({ mode: "delay", delaySeconds: 15 });

    const badDelay = await runCli(["service", "restart", "--delay", "999"]);
    expect(badDelay.exitCode).toBe(1);
    expect(badDelay.stderr).toContain("error: invalid_args");

    const negDelay = await runCli(["service", "restart", "--delay", "-1"]);
    expect(negDelay.exitCode).toBe(1);
    expect(negDelay.stderr).toContain("error: invalid_args");

    const badPort = await runCli(["service", "install", "--port", "99999"]);
    expect(badPort.exitCode).toBe(1);
    expect(badPort.stderr).toContain("error: invalid_port");
  });

  it("refuses service restart when other threads are running unless --force is passed", async () => {
    const home = mkdtempSync(join(tmpdir(), "anva-service-guard-"));
    const xdgConfig = mkdtempSync(join(tmpdir(), "anva-service-xdg-"));
    cleanups.push(() => {
      rmSync(home, { recursive: true, force: true });
      rmSync(xdgConfig, { recursive: true, force: true });
    });

    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      requestedUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return Promise.resolve(
        Response.json({
          threads: [
            {
              id: "th_self",
              agentSlug: "coder",
              title: "Current thread",
              status: "running",
              runtime: { running: true },
            },
            {
              id: "th_other",
              agentSlug: "coder",
              title: "Downloading model",
              status: "running",
              runtime: { running: true },
            },
            {
              id: "th_idle",
              agentSlug: "coder",
              title: "Done",
              status: "completed",
              runtime: { running: false },
            },
          ],
        }),
      );
    });

    const env: NodeJS.ProcessEnv = {
      ANVA_HOME: home,
      ANVA_API: "http://anva-test.invalid",
      ANVA_TOKEN: "tok",
      ANVA_THREAD_ID: "th_self",
      XDG_CONFIG_HOME: xdgConfig,
    };

    // Helper excludes the originating thread and idle threads, and queries running status directly
    const others = await findOtherRunningThreads(env, "th_self");
    expect(others).toEqual([{ id: "th_other", agentSlug: "coder", title: "Downloading model" }]);
    expect(requestedUrls[0]).toBe("http://anva-test.invalid/v1/threads?status=running&limit=200");

    // Restart refuses cleanly without writing restart-notice.json
    const refused = await runCli(["service", "restart", "--delay", "5"], env);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("error: service_busy");
    expect(refused.stderr).toContain("th_other");
    expect(refused.stderr).toContain("Downloading model");
    expect(refused.stderr).toContain("--force");
    expect(existsSync(join(home, "restart-notice.json"))).toBe(false);

    // Passing --force bypasses the busy check (reaches service_not_installed under temp XDG_CONFIG_HOME)
    const forced = await runCli(["service", "restart", "--delay", "5", "--force"], env);
    expect(forced.exitCode).toBe(1);
    expect(forced.stderr).toContain("error: service_not_installed");

    // When daemon is unreachable, guard fails open so recovery restarts still work
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    expect(await findOtherRunningThreads(env, "th_self")).toEqual([]);
  });

  it("waits until the originating thread becomes idle (plus grace) before running restart, and falls back on timeout or unreachable daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anva-wait-idle-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let polls = 0;
    let alwaysRunning = false;
    let sawAuthHeader = "";
    const server = createServer((req, res) => {
      if (req.url === "/v1/threads/th_self") {
        sawAuthHeader = req.headers.authorization ?? "";
        polls += 1;
        const running = alwaysRunning || polls < 3;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            thread: {
              id: "th_self",
              status: running ? "running" : "completed",
              runtime: { running },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const script = buildWaitIdleRestartScript();

    const runScriptAsync = (extraEnv: Record<string, string>) =>
      new Promise<{ readonly status: number | null; readonly stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
            env: { ...process.env, ...extraEnv },
            stdio: ["ignore", "ignore", "pipe"],
          });
          let stderr = "";
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (chunk: string) => {
            stderr += chunk;
          });
          child.on("error", reject);
          child.on("close", (status) => resolve({ status, stderr }));
        },
      );

    // Case 1: thread finishes on poll #3 -> restarts shortly after grace without waiting for timeout
    const marker1 = join(dir, "restarted-1.txt");
    const t0 = Date.now();
    const run1 = await runScriptAsync({
      ANVA_RESTART_URL: baseUrl,
      ANVA_RESTART_TOKEN: "secret-tok",
      ANVA_RESTART_THREAD_ID: "th_self",
      ANVA_RESTART_TIMEOUT_MS: "5000",
      ANVA_RESTART_POLL_MS: "25",
      ANVA_RESTART_GRACE_MS: "50",
      ANVA_RESTART_CMD: `printf ok > ${JSON.stringify(marker1)}`,
    });
    const elapsed1 = Date.now() - t0;
    expect(run1.status).toBe(0);
    expect(sawAuthHeader).toBe("Bearer secret-tok");
    expect(polls).toBe(3);
    expect(readFileSync(marker1, "utf8")).toBe("ok");
    expect(elapsed1).toBeLessThan(2000);

    // Case 2: thread stays running -> falls back to restart when timeout expires
    alwaysRunning = true;
    const marker2 = join(dir, "restarted-2.txt");
    const t1 = Date.now();
    const run2 = await runScriptAsync({
      ANVA_RESTART_URL: baseUrl,
      ANVA_RESTART_TOKEN: "secret-tok",
      ANVA_RESTART_THREAD_ID: "th_self",
      ANVA_RESTART_TIMEOUT_MS: "120",
      ANVA_RESTART_POLL_MS: "25",
      ANVA_RESTART_GRACE_MS: "20",
      ANVA_RESTART_CMD: `printf timeout > ${JSON.stringify(marker2)}`,
    });
    const elapsed2 = Date.now() - t1;
    expect(run2.status).toBe(0);
    expect(readFileSync(marker2, "utf8")).toBe("timeout");
    expect(elapsed2).toBeGreaterThanOrEqual(100);
    expect(elapsed2).toBeLessThan(2000);

    // Case 3: daemon unreachable -> fails open immediately
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const marker3 = join(dir, "restarted-3.txt");
    const t2 = Date.now();
    const run3 = await runScriptAsync({
      ANVA_RESTART_URL: baseUrl,
      ANVA_RESTART_TOKEN: "secret-tok",
      ANVA_RESTART_THREAD_ID: "th_self",
      ANVA_RESTART_TIMEOUT_MS: "5000",
      ANVA_RESTART_POLL_MS: "25",
      ANVA_RESTART_GRACE_MS: "20",
      ANVA_RESTART_CMD: `printf unreachable > ${JSON.stringify(marker3)}`,
    });
    expect(run3.status).toBe(0);
    expect(readFileSync(marker3, "utf8")).toBe("unreachable");
    expect(Date.now() - t2).toBeLessThan(2000);
  });
});
