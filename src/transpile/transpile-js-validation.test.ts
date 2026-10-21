import { describe, it, expect, vi } from "vitest";

// Plain JS typed via JSDoc: passes checkJs, but as a .ts file the JSDoc is ignored (implicit any).
const JS_OUT = [
  "```skill-md",
  "---",
  "name: t",
  "description: t",
  "---",
  "# t",
  "```",
  "```typescript",
  "/** @param {number} x */",
  "function echo(x) { return x; }",
  "console.log(echo(1));",
  "```",
].join("\n");

vi.mock("./llm.js", async (orig) => ({
  ...(await orig<typeof import("./llm.js")>()),
  callLLM: vi.fn(async () => ({ content: JS_OUT })),
}));

import { transpile } from "./transpile.js";
import { loadFromFile } from "../adapters/file.js";
import { parse } from "../parse/parser.js";

describe("LLM output validation language", () => {
  it("claude-code/hermes output is validated as JS, not strict TS", async () => {
    const ir = parse(await loadFromFile("test-fixtures/github-webhook-to-slack.json"));
    const cfg = { baseUrl: "x", apiKey: "x", model: "x", timeoutMs: 1000, maxRetries: 0 };
    const res = await transpile(ir, { target: "claude-code", llmConfig: cfg, forceLlm: true });
    expect(res.validationError ?? "").toBe("");
    expect(res.status).toBe("success");
  }, 60_000);
});
