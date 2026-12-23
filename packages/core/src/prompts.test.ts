import { describe, expect, it } from "vite-plus/test";
import { buildSystemPromptSnapshot, type SystemPromptContext } from "./prompts.ts";

const cliPath = "/home/admin/anva/apps/cli/dist/main.js";

function makeContext(overrides: Partial<SystemPromptContext> = {}): SystemPromptContext {
  return {
    agentSlug: "coder",
    agentName: "Coder",
    agentHome: "/home/admin/.anva/agents/coder",
    persona: "You are a careful reviewer.",
    memory: "# Memory",
    envNames: [],
    envVarsForInline: {},
    noEnv: false,
    cliPath,
    ...overrides,
  };
}

describe("buildSystemPromptSnapshot", () => {
  it("renders the portable anva command in the runtime CLI instructions", () => {
    const prompt = buildSystemPromptSnapshot(makeContext());

    expect(prompt).toContain(
      "CLI (`anva`; run `--help` for full subcommands such as `agent`, `thread`, `harnesses`):",
    );
    expect(prompt).not.toContain(`CLI (\`${cliPath}\`;`);
  });

  it("keeps expanding the absolute CLI path in noEnv prefix instructions", () => {
    const prompt = buildSystemPromptSnapshot(
      makeContext({
        noEnv: true,
        envVarsForInline: {
          ANVA_API: "http://127.0.0.1:3721",
          ANVA_TOKEN: "test-token",
          ANVA_THREAD_ID: "thread-1",
        },
      }),
    );

    expect(prompt).toContain(
      "CLI (`anva`; run `--help` for full subcommands such as `agent`, `thread`, `harnesses`):",
    );
    expect(prompt).toContain(
      `This harness does not inherit custom env; prefix \`${cliPath}\` calls with \`ANVA_API='http://127.0.0.1:3721' ANVA_TOKEN='test-token' ANVA_AGENT_SLUG='coder' ANVA_THREAD_ID='thread-1'\`.`,
    );
  });
});
