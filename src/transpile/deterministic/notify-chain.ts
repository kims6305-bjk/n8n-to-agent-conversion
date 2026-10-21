// ---------------------------------------------------------------------------
// Deterministic transpile (no LLM):
//   Notify chain: trigger -> (set/noOp)* -> [IF] -> (set)* -> sender -> end
//   where sender is Slack chat.postMessage, Telegram sendMessage, or an
//   HTTP POST with a resolved URL/body. The IF branch (when present) is a
//   single string equals/not-equals on a resolvable expression vs a static
//   value; the other branch must be a single noOp sink.
//
// n8n expressions in IF conditions and Set assignments are resolved
// deterministically via ./expressions (pick(data, [...]) helpers).
// Anything unresolvable -> return null -> caller falls back to the LLM.
// Emits plain JavaScript (no TS-only syntax) so the same output works for
// both the OpenClaw (skill.ts) and Claude Code (scripts/run.js) targets.
// ---------------------------------------------------------------------------

import type { IRNode, IREdge, WorkflowIR } from "../../ir/types.js";
import type { TranspileOutput } from "../output-parser.js";
import {
  resolveExpression,
  varNameForNode,
  type ExprContext,
} from "./expressions.js";

const TRIGGER_TYPES = new Set([
  "n8n-nodes-base.webhook",
  "n8n-nodes-base.manualTrigger",
  "n8n-nodes-base.start",
  "n8n-nodes-base.scheduleTrigger",
  "n8n-nodes-base.cronTrigger",
  "n8n-nodes-base.cron",
  "n8n-nodes-base.intervalTrigger",
  "n8n-nodes-base.interval",
  "n8n-nodes-base.executeWorkflowTrigger",
]);

const PASS_THROUGH_TYPES = new Set(["n8n-nodes-base.noOp", "n8n-nodes-base.set"]);
const IF_NODE_TYPE = "n8n-nodes-base.if";
const NOOP_TYPE = "n8n-nodes-base.noOp";
const SET_TYPE = "n8n-nodes-base.set";
const EXEC_TYPE = "n8n-nodes-base.executeWorkflow";
const SLACK_TYPE = "n8n-nodes-base.slack";
const TELEGRAM_TYPE = "n8n-nodes-base.telegram";
const HTTP_TYPE = "n8n-nodes-base.httpRequest";

/** Options for the deterministic templates. */
export interface DeterministicTemplateOpts {
  /** Skill format; controls the relative path to packaged sub-workflows. */
  target?: "openclaw" | "claude-code";
  /** Execute Workflow node id → packaged child slug (workflows/<slug>/run.js). */
  subworkflowSlugs?: Map<string, string>;
  /** True when this workflow is itself a packaged child (workflows/<slug>/run.js). */
  nested?: boolean;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function yamlScalar(s: string): string {
  if (/[\n:#]/.test(s) || /^\s|\s$/.test(s) || s.includes(`"`)) {
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return s;
}

function skillName(ir: WorkflowIR): string {
  return ir.name.replace(/-/g, "_");
}

function activeNodes(ir: WorkflowIR): IRNode[] {
  return ir.nodes.filter((n) => !n.disabled);
}

function mainEdges(ir: WorkflowIR, ids: Set<string>): IREdge[] {
  return ir.edges.filter(
    (e) =>
      e.connectionType === "main" && ids.has(e.sourceNodeId) && ids.has(e.targetNodeId)
  );
}

/** node id -> Map(outputIndex -> targetId) for main edges. */
function outMap(edges: IREdge[]): Map<string, Map<number, string>> {
  const m = new Map<string, Map<number, string>>();
  for (const e of edges) {
    let inner = m.get(e.sourceNodeId);
    if (inner === undefined) {
      inner = new Map<number, string>();
      m.set(e.sourceNodeId, inner);
    }
    inner.set(e.sourceOutputIndex, e.targetNodeId);
  }
  return m;
}

function singleOut0(om: Map<string, Map<number, string>>, id: string): string | null {
  const inner = om.get(id);
  if (inner === undefined || inner.size !== 1 || !inner.has(0)) return null;
  return inner.get(0) ?? null;
}

function getParam(node: IRNode, path: string[]): unknown {
  let cur: unknown = node.parameters;
  for (const k of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

function makeCtx(byId: Map<string, IRNode>): ExprContext {
  const nodeOutputs = new Map<string, string>();
  for (const n of byId.values()) nodeOutputs.set(n.name, varNameForNode(n.name));
  return { dataVar: "data", nodeOutputs };
}

// ---------------------------------------------------------------------------
// IF condition extraction: single string equals/notEquals, resolvable left.
// ---------------------------------------------------------------------------

interface IfCondition {
  leftJs: string;
  op: "eq" | "ne";
  right: string;
  humanLeft: string;
}

function extractIfCondition(ifNode: IRNode, ctx: ExprContext): IfCondition | null {
  if (ifNode.type !== IF_NODE_TYPE) return null;
  const root = getParam(ifNode, ["conditions"]);
  if (root === null || typeof root !== "object" || Array.isArray(root)) return null;
  const r = root as Record<string, unknown>;
  if (r["combinator"] !== "and") return null;
  const conds = r["conditions"];
  if (!Array.isArray(conds) || conds.length !== 1) return null;
  const row = conds[0] as Record<string, unknown>;
  const op = row["operator"] as Record<string, unknown> | undefined;
  if (!op || op["type"] !== "string") return null;
  const operation = String(op["operation"] ?? "");
  const opKind = operation === "equals" ? "eq" : operation === "notEquals" ? "ne" : null;
  if (opKind === null) return null;

  const leftValue = row["leftValue"];
  const rightValue = row["rightValue"];
  if (typeof leftValue !== "string" || typeof rightValue !== "string") return null;
  if (leftValue.trimStart().startsWith("=") === false) return null;
  // Right side must be static (no expression) for the deterministic path.
  if (rightValue.trimStart().startsWith("=")) return null;

  const resolved = resolveExpression(leftValue, ctx);
  if (resolved === null || !resolved.complete) return null;

  return { leftJs: resolved.js, op: opKind, right: rightValue, humanLeft: leftValue };
}

// ---------------------------------------------------------------------------
// Set assignments extraction
// ---------------------------------------------------------------------------

interface Assignment {
  name: string;
  js: string;
}

function extractSetAssignments(setNode: IRNode, ctx: ExprContext): Assignment[] | null {
  if (setNode.type !== SET_TYPE) return null;
  const list = getParam(setNode, ["assignments", "assignments"]);
  if (!Array.isArray(list) || list.length === 0) return null;
  const out: Assignment[] = [];
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const name = rec["name"];
    if (typeof name !== "string" || name.length === 0) return null;
    const value = rec["value"];
    let js: string;
    if (typeof value === "string" && value.trimStart().startsWith("=")) {
      const resolved = resolveExpression(value, ctx);
      if (resolved === null || !resolved.complete) return null;
      js = resolved.js;
    } else if (typeof value === "string") {
      js = JSON.stringify(value);
    } else if (typeof value === "number" || typeof value === "boolean") {
      js = JSON.stringify(value);
    } else if (value === null || value === undefined) {
      js = "undefined";
    } else {
      return null; // objects/arrays as values: let the LLM handle it
    }
    out.push({ name, js });
  }
  return out;
}

function setIncludesOtherFields(setNode: IRNode): boolean {
  const opts = getParam(setNode, ["options"]);
  if (opts !== null && typeof opts === "object" && !Array.isArray(opts)) {
    return (opts as Record<string, unknown>)["includeOtherFields"] === true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Sender extraction
// ---------------------------------------------------------------------------

type Sender =
  | { kind: "slack"; channelJs: string; textJs: string }
  | { kind: "telegram"; chatIdJs: string; textJs: string }
  | { kind: "http"; urlJs: string; method: string; bodyJs: string | null };

function allowedCredentials(node: IRNode, allowed: string[]): boolean {
  return node.credentials.every((c) => allowed.includes(c.type));
}

/**
 * Resolve a sender parameter value: n8n expressions via the deterministic
 * resolver, static strings as JSON literals. Null when unresolvable.
 */
function resolveParamValue(value: unknown, ctx: ExprContext): string | null {
  if (typeof value !== "string") return null;
  if (!value.trimStart().startsWith("=")) return JSON.stringify(value);
  const r = resolveExpression(value, ctx);
  if (r === null || !r.complete) return null;
  return r.js;
}

function extractSender(node: IRNode, ctx: ExprContext): Sender | null {
  if (node.type === SLACK_TYPE) {
    const resource = String(getParam(node, ["resource"]) ?? "message");
    const operation = String(getParam(node, ["operation"]) ?? "post");
    if (resource !== "message" || (operation !== "post" && operation !== "send"))
      return null;
    if (!allowedCredentials(node, ["slackOAuth2Api", "slackApi"])) return null;
    const channelJs = resolveParamValue(getParam(node, ["channel"]), ctx);
    const textJs = resolveParamValue(getParam(node, ["text"]), ctx);
    if (channelJs === null || textJs === null) return null;
    return { kind: "slack", channelJs, textJs };
  }

  if (node.type === TELEGRAM_TYPE) {
    const operation = String(getParam(node, ["operation"]) ?? "sendMessage");
    if (operation !== "sendMessage") return null;
    if (!allowedCredentials(node, ["telegramApi"])) return null;
    const chatIdJs = resolveParamValue(getParam(node, ["chatId"]), ctx);
    const textJs = resolveParamValue(getParam(node, ["text"]), ctx);
    if (chatIdJs === null || textJs === null) return null;
    return { kind: "telegram", chatIdJs, textJs };
  }

  if (node.type === HTTP_TYPE) {
    if (node.credentials.length > 0) return null;
    const method = String(getParam(node, ["method"]) ?? "GET").toUpperCase();
    if (method !== "POST" && method !== "PUT" && method !== "PATCH") return null;
    const urlJs = resolveParamValue(getParam(node, ["url"]), ctx);
    if (urlJs === null) return null;
    let bodyJs: string | null = null;
    const sendBody = getParam(node, ["sendBody"]);
    if (sendBody === true) {
      const params = getParam(node, ["bodyParameters", "parameters"]);
      const jsonBody = getParam(node, ["jsonBody"]);
      if (Array.isArray(params) && params.length > 0) {
        const entries: string[] = [];
        for (const p of params) {
          if (p === null || typeof p !== "object" || Array.isArray(p)) return null;
          const rec = p as Record<string, unknown>;
          if (typeof rec["name"] !== "string") return null;
          const vJs = resolveParamValue(rec["value"], ctx);
          if (vJs === null) return null;
          entries.push(`${JSON.stringify(rec["name"])}: ${vJs}`);
        }
        bodyJs = `{ ${entries.join(", ")} }`;
      } else if (typeof jsonBody === "string" && jsonBody.length > 0) {
        const rj = resolveParamValue(jsonBody, ctx);
        if (rj === null) return null;
        bodyJs = rj;
      } else {
        bodyJs = "{}";
      }
    }
    return { kind: "http", urlJs, method, bodyJs };
  }

  return null;
}

function senderTokenEnv(sender: Sender): string | null {
  if (sender.kind === "slack") return "SLACK_BOT_TOKEN";
  if (sender.kind === "telegram") return "TELEGRAM_BOT_TOKEN";
  return null;
}

// ---------------------------------------------------------------------------
// Shape matching
// ---------------------------------------------------------------------------

interface NotifyPlan {
  trigger: IRNode;
  prefixSteps: ChainStep[];
  ifNode: IRNode | null;
  ifCondition: IfCondition | null;
  branchSteps: ChainStep[];
  sender: IRNode;
  senderSpec: Sender;
  noopSinkId: string | null;
  /** Execute Workflow node id → child slug, for codegen. */
  subworkflowSlugs: Map<string, string>;
}

/** One middle step of the chain: a field assignment or a sub-workflow call. */
interface ChainStep {
  kind: "set" | "exec";
  node: IRNode;
}

/**
 * Match: trigger -> (set/noOp/exec)* -> [IF ->] (set/exec)* -> sender,
 * all nodes covered. Execute Workflow steps require a resolved child slug
 * in opts.subworkflowSlugs. The non-sender IF branch (when IF present) must
 * be a single noOp sink.
 */
export function matchNotifyChain(
  ir: WorkflowIR,
  opts?: DeterministicTemplateOpts
): NotifyPlan | null {
  const active = activeNodes(ir);
  const ids = new Set(active.map((n) => n.id));
  const byId = new Map(active.map((n) => [n.id, n]));
  const edges = mainEdges(ir, ids);
  const om = outMap(edges);
  const ctx = makeCtx(byId);
  const subworkflowSlugs = opts?.subworkflowSlugs ?? new Map<string, string>();

  const inDegree = new Map<string, number>();
  for (const n of active) inDegree.set(n.id, 0);
  for (const e of edges) inDegree.set(e.targetNodeId, (inDegree.get(e.targetNodeId) ?? 0) + 1);
  const heads = active.filter((n) => (inDegree.get(n.id) ?? 0) === 0);
  if (heads.length !== 1) return null;
  const trigger = heads[0]!;
  if (!TRIGGER_TYPES.has(trigger.type)) return null;
  if (trigger.credentials.length > 0) return null;

  const seen = new Set<string>([trigger.id]);

  /** Consume one middle step; null when the node isn't a valid step. */
  const takeStep = (n: IRNode): ChainStep | null => {
    if (n.credentials.length > 0) return null;
    if (n.type === SET_TYPE) {
      if (extractSetAssignments(n, ctx) === null) return null;
      return { kind: "set", node: n };
    }
    if (n.type === EXEC_TYPE) {
      if (!subworkflowSlugs.has(n.id)) return null;
      return { kind: "exec", node: n };
    }
    return null;
  };

  /**
   * Walk a linear run of steps starting at headId, appending to steps.
   * Returns the id of the first node that isn't a step (or null at the end).
   * A credentialed noOp is returned as-is to signal refusal (caller checks).
   */
  const walkSteps = (headId: string | null, steps: ChainStep[]): string | null => {
    let c: string | null = headId;
    while (c !== null) {
      const n = byId.get(c);
      if (n === undefined) break;
      if (n.type === NOOP_TYPE) {
        if (n.credentials.length > 0) return c; // signal refusal via credentialed noOp
        seen.add(n.id);
        c = singleOut0(om, n.id);
        continue;
      }
      const step = takeStep(n);
      if (step === null) break;
      steps.push(step);
      seen.add(n.id);
      c = singleOut0(om, n.id);
    }
    return c;
  };

  /** True when the walk stopped at a credentialed noOp (refusal signal). */
  const isRefusal = (stoppedAt: string | null): boolean => {
    if (stoppedAt === null) return false;
    const n = byId.get(stoppedAt);
    return n !== undefined && n.type === NOOP_TYPE && n.credentials.length > 0;
  };

  // Linear prefix of middle steps
  const prefixSteps: ChainStep[] = [];
  let cur: string | null = walkSteps(singleOut0(om, trigger.id), prefixSteps);
  if (isRefusal(cur)) return null;
  if (cur === null) return null;

  let ifNode: IRNode | null = null;
  let ifCondition: IfCondition | null = null;
  let noopSinkId: string | null = null;
  let branchHeadId: string;

  const maybeIf = byId.get(cur);
  if (maybeIf !== undefined && maybeIf.type === IF_NODE_TYPE) {
    ifNode = maybeIf;
    if (ifNode.credentials.length > 0) return null;
    const cond = extractIfCondition(ifNode, ctx);
    if (cond === null) return null;
    ifCondition = cond;
    seen.add(ifNode.id);
    const inner = om.get(ifNode.id);
    if (inner === undefined || inner.size !== 2 || !inner.has(0) || !inner.has(1))
      return null;
    const b0 = inner.get(0)!;
    const b1 = inner.get(1)!;
    // One branch -> sender chain, the other -> single noOp sink.
    const b0IsSink = isNoOpSink(b0, byId, om);
    const b1IsSink = isNoOpSink(b1, byId, om);
    if (b0IsSink === b1IsSink) return null;
    if (b0IsSink) {
      noopSinkId = b0;
      branchHeadId = b1;
    } else {
      noopSinkId = b1;
      branchHeadId = b0;
    }
    seen.add(noopSinkId);
  } else {
    branchHeadId = cur;
  }

  // Sender branch: (set/exec)* -> sender (terminal)
  const branchSteps: ChainStep[] = [];
  let bcur: string | null = walkSteps(branchHeadId, branchSteps);
  if (isRefusal(bcur)) return null;
  if (bcur === null) return null;
  const sender = byId.get(bcur);
  if (sender === undefined) return null;
  const senderSpec = extractSender(sender, ctx);
  if (senderSpec === null) return null;
  // Sender must be terminal on main outputs
  const senderOuts = om.get(sender.id);
  if (senderOuts !== undefined && senderOuts.size > 0) return null;
  seen.add(sender.id);

  if (!active.every((n) => seen.has(n.id))) return null;

  return {
    trigger,
    prefixSteps,
    ifNode,
    ifCondition,
    branchSteps,
    sender,
    senderSpec,
    noopSinkId,
    subworkflowSlugs,
  };
}

function isNoOpSink(
  id: string,
  byId: Map<string, IRNode>,
  om: Map<string, Map<number, string>>
): boolean {
  const n = byId.get(id);
  if (n === undefined || n.type !== NOOP_TYPE) return false;
  if (n.credentials.length > 0) return false;
  const outs = om.get(id);
  return outs === undefined || outs.size === 0;
}

// ---------------------------------------------------------------------------
// Code generation (plain JavaScript — valid for both skill.ts and run.js)
// ---------------------------------------------------------------------------

function escJsString(s: string): string {
  return JSON.stringify(s);
}

function genSetBlock(setNode: IRNode, ctx: ExprContext): string {
  const assigns = extractSetAssignments(setNode, ctx)!;
  const varName = varNameForNode(setNode.name);
  const lines = assigns.map((a) => `    ${JSON.stringify(a.name)}: ${a.js},`);
  const merge = setIncludesOtherFields(setNode);
  return [
    `  // Set node "${setNode.name}"`,
    `  const ${varName} = {`,
    ...lines,
    `  };`,
    merge ? `  data = { ...data, ...${varName} };` : `  data = ${varName};`,
  ].join("\n");
}

/** Generate the sub-workflow call step: data = await runSubworkflow(slug, data). */
function genExecBlock(execNode: IRNode, slug: string): string {
  return [
    `  // Execute Workflow node "${execNode.name}" -> sub-workflow "${slug}"`,
    `  data = await runSubworkflow(${JSON.stringify(slug)}, data);`,
  ].join("\n");
}

function genStepBlock(
  step: ChainStep,
  ctx: ExprContext,
  subworkflowSlugs: Map<string, string>
): string {
  if (step.kind === "exec") {
    return genExecBlock(step.node, subworkflowSlugs.get(step.node.id)!);
  }
  return genSetBlock(step.node, ctx);
}

function genSenderBlock(plan: NotifyPlan): { code: string; env: string | null } {
  const s = plan.senderSpec;
  const env = senderTokenEnv(s);
  if (s.kind === "slack") {
    return {
      env,
      code: [
        `  // Slack node "${plan.sender.name}" -> chat.postMessage`,
        `  await postJson("https://slack.com/api/chat.postMessage", {`,
        `    "Authorization": \`Bearer \${${env}}\`,`,
        `  }, {`,
        `    "channel": ${s.channelJs},`,
        `    "text": ${s.textJs},`,
        `  });`,
      ].join("\n"),
    };
  }
  if (s.kind === "telegram") {
    return {
      env,
      code: [
        `  // Telegram node "${plan.sender.name}" -> sendMessage`,
        `  await postJson(\`https://api.telegram.org/bot\${${env}}/sendMessage\`, {}, {`,
        `    "chat_id": ${s.chatIdJs},`,
        `    "text": ${s.textJs},`,
        `  });`,
      ].join("\n"),
    };
  }
  const bodyPart =
    s.bodyJs === null
      ? `  await postJson(${s.urlJs}, {}, null);`
      : `  await postJson(${s.urlJs}, {}, ${s.bodyJs});`;
  return {
    env,
    code: [`  // HTTP node "${plan.sender.name}" -> ${s.method}`, bodyPart].join("\n"),
  };
}

/**
 * Inline helper: run a packaged sub-workflow script as a child process.
 * Child contract: JSON object on stdin → JSON object on stdout, exit≠0 on error.
 * @param {string} slug child slug (workflows/<slug>/run.js, relative to skill root)
 * @param {any} data input object
 */
function runSubworkflowHelper(skillRootFromImpl: string): string {
  return `/** Run a packaged sub-workflow. @param {string} slug @param {any} data */
function runSubworkflow(slug, data) {
  const { spawn } = require("node:child_process");
  const { join } = require("node:path");
  return new Promise((resolvePromise, rejectPromise) => {
    const script = join(__dirname, ${skillRootFromImpl}, "workflows", slug, "run.js");
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error("sub-workflow \\"" + slug + "\\" exited " + code + ": " + err.slice(0, 300)));
        return;
      }
      try {
        resolvePromise(JSON.parse(out));
      } catch {
        rejectPromise(new Error("sub-workflow \\"" + slug + "\\" returned invalid JSON"));
      }
    });
    child.stdin.write(JSON.stringify(data));
    child.stdin.end();
  });
}
`;
}

function buildImplJs(
  ir: WorkflowIR,
  plan: NotifyPlan,
  target: "openclaw" | "claude-code",
  nested = false
): string {
  const ctx = makeCtx(new Map(activeNodes(ir).map((n) => [n.id, n])));
  const sender = genSenderBlock(plan);
  const envName = sender.env;
  const envCheck = envName
    ? [
        `const ${envName} = process.env.${envName};`,
        `if (!${envName}) {`,
        `  console.error("error: ${envName} is not set");`,
        `  process.exit(1);`,
        `}`,
        ``,
      ].join("\n")
    : "";

  const ifBlock =
    plan.ifNode !== null && plan.ifCondition !== null
      ? [
          ``,
          `  // IF node "${plan.ifNode.name}": skip unless ${plan.ifCondition.humanLeft.replace(/^=/, "")} ${plan.ifCondition.op === "eq" ? "equals" : "not-equals"} "${plan.ifCondition.right}"`,
          `  if (String(${plan.ifCondition.leftJs} ?? "") ${plan.ifCondition.op === "eq" ? "!==" : "==="} ${escJsString(plan.ifCondition.right)}) {`,
          `    console.log("skipped: condition not met (n8n false branch)");`,
          `    return;`,
          `  }`,
        ].join("\n")
      : "";

  const prefixBlocks = plan.prefixSteps
    .map((s) => genStepBlock(s, ctx, plan.subworkflowSlugs))
    .join("\n");
  const branchBlocks = plan.branchSteps
    .map((s) => genStepBlock(s, ctx, plan.subworkflowSlugs))
    .join("\n");

  const hasExec = [...plan.prefixSteps, ...plan.branchSteps].some((s) => s.kind === "exec");
  // Impl location: workflows/<slug>/run.js (nested child), scripts/run.js
  // (claude-code) or skill.ts (openclaw, skill root).
  const skillRootFromImpl = nested ? `"..", ".."` : target === "claude-code" ? `".."` : `"."`;
  const subHelper = hasExec ? runSubworkflowHelper(skillRootFromImpl) + "\n" : "";

  // A sub-workflow (Execute Workflow Trigger) is invoked as a child process:
  // it must print its result object as JSON instead of a "sent." marker.
  const isSubworkflow = plan.trigger.type === "n8n-nodes-base.executeWorkflowTrigger";
  const finalLine = isSubworkflow
    ? `  console.log(JSON.stringify(data));`
    : `  console.log("sent.");`;

  return `#!/usr/bin/env node
// ${ir.displayName} — deterministic notify template (n8n-to-agent)
const { readFileSync } = require("node:fs");

${envCheck}/** Safe deep access: undefined when a segment is missing. @param {any} obj @param {(string|number)[]} path */
function pick(obj, path) {
  let cur = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[k];
  }
  return cur;
}

${subHelper}/** POST JSON and throw on non-2xx. @param {string} url @param {Object<string,string>} headers @param {any} body */
async function postJson(url, headers, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, headers),
    body: body === null || body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  if (!res.ok) throw new Error("HTTP " + res.status + ": " + text.slice(0, 300));
  return text;
}

(async () => {
  let payload = {};
  try {
    const raw = readFileSync(0, "utf-8").trim();
    if (raw) payload = JSON.parse(raw);
  } catch {
    console.error("error: invalid JSON on stdin");
    process.exit(1);
  }
  let data = payload;
${prefixBlocks ? prefixBlocks + "\n" : ""}${ifBlock}
${branchBlocks ? branchBlocks + "\n" : ""}
${sender.code}
${finalLine}
})().catch((e) => {
  console.error("error: " + (e && e.message ? e.message : e));
  process.exit(1);
});
`;
}

function describeTrigger(trigger: IRNode): string {
  if (trigger.type === "n8n-nodes-base.webhook") {
    const path = trigger.parameters["path"];
    const method = String(trigger.parameters["httpMethod"] ?? "GET").toUpperCase();
    const p = typeof path === "string" && path.trim().length > 0 ? path.trim() : "...";
    return `Inbound webhook: ${method} \`/${p}\` (pipe the webhook JSON payload on stdin).`;
  }
  if (trigger.type === "n8n-nodes-base.manualTrigger" || trigger.type === "n8n-nodes-base.start") {
    return "Manual execution: pipe the input JSON payload on stdin.";
  }
  if (trigger.type === "n8n-nodes-base.executeWorkflowTrigger") {
    return "Sub-workflow: reads the caller's data object as JSON on stdin, writes the resulting JSON object to stdout.";
  }
  return "Scheduled execution: pipe the trigger payload JSON on stdin (or empty).";
}

function stepLabel(step: ChainStep, subworkflowSlugs: Map<string, string>): string {
  if (step.kind === "exec") {
    return `Sub-workflow(${subworkflowSlugs.get(step.node.id) ?? "?"}) → `;
  }
  return `Set(${step.node.name}) → `;
}

function buildSkillMd(ir: WorkflowIR, plan: NotifyPlan): string {
  const name = skillName(ir);
  const senderKind =
    plan.senderSpec.kind === "slack"
      ? "Slack"
      : plan.senderSpec.kind === "telegram"
        ? "Telegram"
        : "HTTP";
  const desc = `Send a ${senderKind} notification from "${ir.displayName}" (n8n notify chain).`;
  const envName = senderTokenEnv(plan.senderSpec);
  const envLine = envName ? `"env":["${envName}"]` : `"env":[]`;
  const ifLine =
    plan.ifCondition !== null
      ? `\nOnly sends when \`${plan.ifCondition.humanLeft}\` ${plan.ifCondition.op === "eq" ? "equals" : "does not equal"} \`${plan.ifCondition.right}\`; otherwise it exits 0 after logging (n8n false branch).`
      : "";

  const chainDesc = `${plan.ifNode !== null ? `IF → ` : ""}${[...plan.prefixSteps, ...plan.branchSteps].map((s) => stepLabel(s, plan.subworkflowSlugs)).join("")}${senderKind} send.`;

  const execSteps = [...plan.prefixSteps, ...plan.branchSteps].filter((s) => s.kind === "exec");
  const subLine =
    execSteps.length > 0
      ? `\nCalls sub-workflows (packaged under \`workflows/\`, invoked via stdin/stdout JSON):\n${execSteps
          .map(
            (s) =>
              `- Execute Workflow node "${s.node.name}" → \`workflows/${plan.subworkflowSlugs.get(s.node.id)}/run.js\``
          )
          .join("\n")}\n`
      : "";

  return `---
name: ${name}
description: ${yamlScalar(desc)}
metadata: {"openclaw":{"requires":{"bins":["node"],${envLine}},"emoji":"🔔"}}
---

# ${ir.displayName}

${describeTrigger(plan.trigger)}${ifLine}
${subLine}
This skill was generated deterministically (no LLM) from the n8n notify chain:
${chainDesc}

## Usage

\`\`\`bash
echo '{"action":"submitted"}' | node {baseDir}/skill.ts
\`\`\`
${envName ? `\nRequires \`${envName}\` in the environment.\n` : ""}
## Exit codes

- \`0\` — sent, or intentionally skipped (condition not met)
- \`1\` — error (invalid JSON, missing env, or HTTP failure)
`;
}

/** Try the deterministic notify-chain template. Null when the shape mismatches. */
export function tryDeterministicNotifyChain(
  ir: WorkflowIR,
  opts?: DeterministicTemplateOpts
): TranspileOutput | null {
  const plan = matchNotifyChain(ir, opts);
  if (plan === null) return null;
  return {
    skillMd: buildSkillMd(ir, plan),
    skillTs: buildImplJs(ir, plan, opts?.target ?? "openclaw", opts?.nested === true),
  };
}
