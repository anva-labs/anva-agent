import { describe, expect, it } from "vite-plus/test";
import {
  buildSystemPromptSnapshot,
  hashPromptSnapshot,
  type SystemPromptContext,
} from "./prompts.ts";

function makeContext(overrides: Partial<SystemPromptContext> = {}): SystemPromptContext {
  return {
    agentSlug: "coder",
    agentName: "Coder",
    agentHome: "/home/admin/.anva/agents/coder",
    persona: "You are a careful reviewer.",
    memory: "# Memory",
    envNames: [],
    ...overrides,
  };
}

describe("buildSystemPromptSnapshot", () => {
  it("orders persona, anva_runtime, then memory_snapshot without inline tokens", () => {
    const prompt = buildSystemPromptSnapshot(makeContext({ envNames: ["API_KEY", "GH_TOKEN"] }));

    expect(prompt).toContain(
      "CLI (`anva`; run `--help` for full subcommands such as `agent`, `thread`, `harnesses`):",
    );
    expect(prompt).toContain(
      "- `MEMORY.md`: frozen long-term memory snapshot below; edit on disk to persist notes across sessions.",
    );
    expect(prompt).not.toContain("memory snapshot above");
    expect(prompt).toContain(
      "Shell env vars available: `API_KEY`, `GH_TOKEN` (never print secrets).",
    );
    expect(prompt).not.toContain("ANVA_TOKEN=");

    const personaIdx = prompt.indexOf("<persona>");
    const runtimeIdx = prompt.indexOf("<anva_runtime>");
    const memoryIdx = prompt.indexOf("<memory_snapshot>");
    expect(personaIdx).toBeGreaterThanOrEqual(0);
    expect(runtimeIdx).toBeGreaterThan(personaIdx);
    expect(memoryIdx).toBeGreaterThan(runtimeIdx);
  });

  it("produces deterministic SHA-256 hashes for prompt snapshots", () => {
    const a = buildSystemPromptSnapshot(makeContext());
    const b = buildSystemPromptSnapshot(makeContext());
    const c = buildSystemPromptSnapshot(makeContext({ memory: "# Updated Memory" }));

    expect(hashPromptSnapshot(a)).toBe(hashPromptSnapshot(b));
    expect(hashPromptSnapshot(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPromptSnapshot(a)).not.toBe(hashPromptSnapshot(c));
  });
});
