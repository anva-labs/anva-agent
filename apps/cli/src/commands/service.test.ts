import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { runCli } from "../main.ts";
import { findOtherRunningThreads, renderLaunchdPlist, renderSystemdUnit } from "./service.ts";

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
    const badDelay = await runCli(["service", "restart", "--delay", "999"]);
    expect(badDelay.exitCode).toBe(1);
    expect(badDelay.stderr).toContain("error: invalid_args");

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

    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        Response.json({
          threads: [
            {
              id: "th_self",
              agentSlug: "xiaohu",
              title: "Current thread",
              status: "running",
              runtime: { running: true },
            },
            {
              id: "th_other",
              agentSlug: "xiaohu",
              title: "Downloading model",
              status: "running",
              runtime: { running: true },
            },
            {
              id: "th_idle",
              agentSlug: "xiaohu",
              title: "Done",
              status: "completed",
              runtime: { running: false },
            },
          ],
        }),
      ),
    );

    const env: NodeJS.ProcessEnv = {
      ANVA_HOME: home,
      ANVA_API: "http://anva-test.invalid",
      ANVA_TOKEN: "tok",
      ANVA_THREAD_ID: "th_self",
      XDG_CONFIG_HOME: xdgConfig,
    };

    // Helper excludes the originating thread and idle threads
    const others = await findOtherRunningThreads(env, "th_self");
    expect(others).toEqual([{ id: "th_other", agentSlug: "xiaohu", title: "Downloading model" }]);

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
});
