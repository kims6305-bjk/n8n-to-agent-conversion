import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFromFile } from "../../adapters/file.js";
import { parse } from "../../parse/parser.js";
import { tryDeterministicNotifyChain } from "./notify-chain.js";
import { validateTypeScript } from "../validate.js";

async function loadIr(fixture: string) {
  const raw = await loadFromFile(`test-fixtures/${fixture}.json`);
  return parse(raw);
}

describe("tryDeterministicNotifyChain", () => {
  it("converts the GitHub->Slack fixture deterministically", async () => {
    const ir = await loadIr("github-webhook-to-slack");
    const out = tryDeterministicNotifyChain(ir);
    expect(out).not.toBeNull();
    expect(out!.skillMd).toContain("name: github_pr_review_notifier");
    expect(out!.skillMd).toContain("SLACK_BOT_TOKEN");
    // Resolved expressions appear as pick() calls, not raw {{ }}.
    expect(out!.skillTs).toContain('pick(data, ["action"])');
    expect(out!.skillTs).toContain('pick(data, ["review", "user", "login"])');
    expect(out!.skillTs).toContain("chat.postMessage");
    // No unresolved n8n expressions remain in generated code
    // (the IF comment quotes the original for documentation).
    expect(out!.skillTs).not.toContain("={{");
    // Plain JS: no TS-only syntax.
    expect(out!.skillTs).not.toContain("as const");
    expect(out!.skillTs).not.toContain(": string");
  });

  it("generated code passes tsc validation", async () => {
    const ir = await loadIr("github-webhook-to-slack");
    const out = tryDeterministicNotifyChain(ir)!;
    const v = await validateTypeScript(out.skillTs, "js");
    expect(v.valid).toBe(true);
  }, 30_000);

  it("false branch exits 0 without network", async () => {
    const ir = await loadIr("github-webhook-to-slack");
    const out = tryDeterministicNotifyChain(ir)!;
    const dir = mkdtempSync(join(tmpdir(), "notify-test-"));
    const file = join(dir, "run.js");
    writeFileSync(file, out.skillTs, "utf-8");
    const stdout = execFileSync("node", [file], {
      input: JSON.stringify({ action: "commented" }),
      encoding: "utf-8",
      env: { ...process.env, SLACK_BOT_TOKEN: "xoxb-test" },
    });
    expect(stdout).toContain("skipped");
  });

  it("true branch posts the resolved message (mocked fetch)", async () => {
    const ir = await loadIr("github-webhook-to-slack");
    const out = tryDeterministicNotifyChain(ir)!;
    const dir = mkdtempSync(join(tmpdir(), "notify-test-"));
    const file = join(dir, "run.js");
    // Stub global fetch to capture the request instead of hitting slack.com.
    const harness = `
const calls = [];
global.fetch = async (url, opts) => {
  calls.push({ url, opts });
  return { ok: true, text: async () => "ok" };
};
const origLog = console.log;
let logged = "";
console.log = (s) => { logged += String(s); };
`;
    writeFileSync(
      file,
      out.skillTs.replace(
        "(async () => {",
        `${harness}\n(async () => {\nprocess.on("exit", () => { origLog("CALLS:" + JSON.stringify(calls.map(c => ({url: c.url, body: JSON.parse(c.opts.body)})))); origLog("LOGGED:" + logged); });`
      ),
      "utf-8"
    );
    const stdout = execFileSync("node", [file], {
      input: JSON.stringify({
        action: "submitted",
        review: { user: { login: "octocat" }, state: "approved" },
        pull_request: {
          number: 42,
          title: "Fix login race",
          html_url: "https://github.com/org/repo/pull/42",
        },
      }),
      encoding: "utf-8",
      env: { ...process.env, SLACK_BOT_TOKEN: "xoxb-test" },
    });
    expect(stdout).toContain("https://slack.com/api/chat.postMessage");
    expect(stdout).toContain("#code-reviews");
    expect(stdout).toContain("octocat reviewed PR #42");
  });

  it("returns null for non-notify workflows", async () => {
    const ir = await loadIr("schedule-http-ping");
    expect(tryDeterministicNotifyChain(ir)).toBeNull();
  });

  it("returns null when an expression is unresolvable", async () => {
    const ir = await loadIr("github-webhook-to-slack");
    // Corrupt the Set assignment with an unresolvable expression.
    const setNode = ir.nodes.find((n) => n.name === "Format Slack Message")!;
    const assigns = (
      setNode.parameters["assignments"] as {
        assignments: Array<{ name: string; value: string }>;
      }
    ).assignments;
    assigns[1]!.value = "={{ $jmespath($json, 'a') }}";
    expect(tryDeterministicNotifyChain(ir)).toBeNull();
  });
});
