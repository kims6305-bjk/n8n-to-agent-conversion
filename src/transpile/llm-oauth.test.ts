import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadLLMConfig, oauthCommand, flattenMessages, hermesDefaults, LLMError } from "./llm.js";

const KEYS = ["LLM_PROVIDER", "LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("OAuth providers", () => {
  it("LLM_PROVIDER=hermes needs no API key", () => {
    for (const k of KEYS) delete process.env[k];
    process.env["LLM_PROVIDER"] = "hermes";
    const c = loadLLMConfig();
    expect(c.provider).toBe("hermes");
    expect(c.apiKey).toBe("");
    expect(c.timeoutMs).toBeGreaterThanOrEqual(300_000);
  });

  it("rejects unknown providers and points to OAuth when nothing is set", () => {
    for (const k of KEYS) delete process.env[k];
    process.env["LLM_PROVIDER"] = "nope";
    expect(() => loadLLMConfig()).toThrow(LLMError);
    delete process.env["LLM_PROVIDER"];
    expect(() => loadLLMConfig()).toThrow(/LLM_PROVIDER=hermes/);
  });

  it("builds stdin-based argv for each CLI", () => {
    process.env["LLM_HERMES_PROVIDER"] = "anthropic";
    const [, h] = oauthCommand("hermes", "m1");
    delete process.env["LLM_HERMES_PROVIDER"];
    // untrusted workflow JSON is in the prompt: the agent must run with no side-effecting tools
    expect(h).toEqual(expect.arrayContaining(["--safe-mode", "-t", "todo", "--provider", "anthropic", "-m", "m1"]));
    expect(h.indexOf("--safe-mode")).toBeLessThan(h.indexOf("chat"));
    expect(oauthCommand("claude", "sonnet")).toEqual(["claude", ["-p", "--output-format", "text", "--tools", "", "--model", "sonnet"]]);
    expect(flattenMessages([{ role: "system", content: "S" }, { role: "user", content: "U" }])).toBe(
      "### SYSTEM\nS\n\n### USER\nU"
    );
  });

  it("reads model/provider from a Hermes config.yaml", () => {
    const d = mkdtempSync(join(tmpdir(), "hh-"));
    writeFileSync(join(d, "config.yaml"), "model:\n  default: claude-x\n  provider: anthropic\nproviders:\n  foo: 1\n");
    expect(hermesDefaults(d)).toEqual({ model: "claude-x", provider: "anthropic" });
    expect(hermesDefaults(join(d, "missing"))).toEqual({ model: "", provider: "" });
  });
});
