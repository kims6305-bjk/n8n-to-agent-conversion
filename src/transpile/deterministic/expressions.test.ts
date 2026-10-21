import { describe, it, expect } from "vitest";
import {
  resolveExpression,
  isN8nExpression,
  varNameForNode,
  type ExprContext,
} from "./expressions.js";

const ctx: ExprContext = {
  dataVar: "data",
  nodeOutputs: new Map([["Format Slack Message", "out_format_slack_message"]]),
};

function js(value: string, c: ExprContext = ctx): string | null {
  const r = resolveExpression(value, c);
  if (r === null) return null;
  expect(r.complete).toBe(true);
  return r.js;
}

describe("isN8nExpression", () => {
  it("detects = prefix", () => {
    expect(isN8nExpression("={{ $json.a }}")).toBe(true);
    expect(isN8nExpression("=$json.a")).toBe(true);
    expect(isN8nExpression("plain")).toBe(false);
    expect(isN8nExpression(42)).toBe(false);
  });
});

describe("varNameForNode", () => {
  it("sanitizes names", () => {
    expect(varNameForNode("Format Slack Message")).toBe("out_format_slack_message");
    expect(varNameForNode("HTTP Request (Huggingface)")).toBe("out_http_request_huggingface");
  });
});

describe("resolveExpression", () => {
  it("returns null for non-expressions", () => {
    expect(resolveExpression("plain text", ctx)).toBeNull();
  });

  it("resolves simple $json paths", () => {
    expect(js("={{ $json.action }}")).toBe('pick(data, ["action"])');
    expect(js("={{$json.review.user.login}}")).toBe(
      'pick(data, ["review", "user", "login"])'
    );
  });

  it("resolves bracket access", () => {
    expect(js('={{ $json["my field"] }}')).toBe('pick(data, ["my field"])');
    expect(js("={{ $json.items[0].name }}")).toBe('pick(data, ["items", 0, "name"])');
  });

  it("resolves bare $json", () => {
    expect(js("={{ $json }}")).toBe("data");
  });

  it("resolves multi-block template strings like the Slack fixture", () => {
    const v =
      '={{ $json.review.user.login }} reviewed PR #{{ $json.pull_request.number }}: *{{ $json.review.state }}*';
    const r = resolveExpression(v, ctx)!;
    expect(r.complete).toBe(true);
    expect(r.js.startsWith("`")).toBe(true);
    expect(r.js).toContain('pick(data, ["review", "user", "login"])');
    expect(r.js).toContain('pick(data, ["pull_request", "number"])');
    expect(r.js).toContain("reviewed PR #");
  });

  it("resolves $input variants", () => {
    expect(js("={{ $input.first().json.id }}")).toBe('pick(data, ["id"])');
    expect(js("={{ $input.all()[0].json.id }}")).toBe('pick(data, ["id"])');
  });

  it('resolves $node["Name"].json paths', () => {
    expect(js('={{ $node["Format Slack Message"].json.text }}')).toBe(
      'pick(out_format_slack_message, ["text"])'
    );
  });

  it("resolves $('Name').first().json paths", () => {
    expect(js("={{ $('Format Slack Message').first().json.text }}")).toBe(
      'pick(out_format_slack_message, ["text"])'
    );
  });

  it("resolves $now and $env", () => {
    expect(js("={{ $now.toISO() }}")).toBe("new Date().toISOString()");
    expect(js("={{ $env.MY_KEY }}")).toBe("process.env.MY_KEY");
  });

  it("marks unknown node references unresolvable", () => {
    const r = resolveExpression('={{ $node["Nope"].json.x }}', ctx)!;
    expect(r.complete).toBe(false);
    expect(r.unresolvable.length).toBe(1);
  });

  it("marks helpers unresolvable", () => {
    const r = resolveExpression("={{ $jmespath($json, 'a') }}", ctx)!;
    expect(r.complete).toBe(false);
  });

  it("rejects method calls on data", () => {
    const r = resolveExpression("={{ $json.items.map(x => x) }}", ctx)!;
    expect(r.complete).toBe(false);
  });

  it("handles raw = without braces", () => {
    expect(js("=$json.action")).toBe('pick(data, ["action"])');
  });
});
