import type {
  WorkflowIR,
  IRNode,
  IREdge,
  IRWarning,
  CredentialRef,
} from "../ir/types.js";
import type { N8nWorkflowJson, N8nRawNode } from "./n8n-schema.js";
import { categorizeNode, deriveTriggerType } from "./categorize.js";
import { assessIRQuality } from "./quality.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Convert any string to kebab-case for use as a directory name. */
function toKebabCase(s: string): string {
  const result = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return result || "unnamed-workflow";
}

/** Check whether any value in a parameter object contains an n8n expression. */
function containsExpression(value: unknown): boolean {
  if (typeof value === "string") {
    return value.includes("={{") || value.startsWith("=");
  }
  if (Array.isArray(value)) {
    return value.some(containsExpression);
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some(containsExpression);
  }
  return false;
}

/** Deduplicate credential refs by type+name pair. */
function dedupeCredentials(refs: CredentialRef[]): CredentialRef[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = `${r.type}:${r.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Required-parameter gap check
// ---------------------------------------------------------------------------

function isEmptyParam(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === "string") return v.trim().length === 0;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

function getParamPath(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const k of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/**
 * Flag required-but-empty parameters per node type. This turns "skeleton"
 * templates (e.g. published n8n.io templates with empty parameters) into an
 * explicit fill-in checklist instead of silently generating broken skills.
 */
function checkRequiredParams(raw: N8nRawNode, warnings: IRWarning[]): void {
  const params = (raw.parameters ?? {}) as Record<string, unknown>;
  const missing: string[] = [];
  const need = (label: string, path: string[]): void => {
    if (isEmptyParam(getParamPath(params, path))) missing.push(label);
  };

  switch (raw.type) {
    case "n8n-nodes-base.httpRequest":
      need("url", ["url"]);
      break;
    case "n8n-nodes-base.slack": {
      const resource = String(params["resource"] ?? "message");
      const operation = String(params["operation"] ?? "post");
      if (resource === "message") {
        need("channel", ["channel"]);
        if (operation === "post" || operation === "update") need("text", ["text"]);
      }
      break;
    }
    case "n8n-nodes-base.telegram": {
      const op = String(params["operation"] ?? "sendMessage");
      if (/send/i.test(op)) {
        need("chatId", ["chatId"]);
        if (!/poll|getupdates/i.test(op)) need("text", ["text"]);
      }
      break;
    }
    case "n8n-nodes-base.if": {
      const conds = getParamPath(params, ["conditions", "conditions"]);
      if (!Array.isArray(conds) || conds.length === 0) missing.push("conditions.conditions");
      break;
    }
    case "n8n-nodes-base.set": {
      const assigns = getParamPath(params, ["assignments", "assignments"]);
      if (!Array.isArray(assigns) || assigns.length === 0)
        missing.push("assignments.assignments");
      break;
    }
    default:
      break;
  }

  for (const label of missing) {
    warnings.push({
      nodeId: raw.id ?? raw.name ?? "unknown",
      nodeName: raw.name ?? "Unnamed Node",
      nodeType: raw.type ?? "unknown",
      reason: "missing_required_param",
      detail: `Required parameter "${label}" is empty for ${raw.type}. Fill it in n8n before converting, or the generated skill will need manual completion.`,
    });
  }
}

// ---------------------------------------------------------------------------
// Dangling-edge fuzzy repair
// ---------------------------------------------------------------------------

function normalizeNodeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Try to repair a dangling node reference: if exactly one known node name is
 * a normalized substring of the reference (or vice versa), treat it as the
 * intended target. Returns the matched node name, or undefined.
 */
function fuzzyRepairTarget(
  refName: string,
  nodeIdByName: Map<string, string>
): string | undefined {
  const n = normalizeNodeName(refName);
  if (n.length < 3) return undefined;
  const matches: string[] = [];
  for (const nodeName of nodeIdByName.keys()) {
    const nn = normalizeNodeName(nodeName);
    if (nn.length < 3 || nn === n) continue;
    if (n.includes(nn) || nn.includes(n)) matches.push(nodeName);
  }
  if (matches.length === 1) return matches[0];
  return undefined;
}

// ---------------------------------------------------------------------------
// Node parsing
// ---------------------------------------------------------------------------

function parseNode(raw: N8nRawNode, warnings: IRWarning[]): IRNode {
  const id = raw.id ?? raw.name ?? "unknown";
  const name = raw.name ?? "Unnamed Node";
  const type = raw.type ?? "unknown";
  const parameters = raw.parameters ?? {};
  const category = categorizeNode(type);
  const hasExpressions = containsExpression(parameters);
  const disabled = raw.disabled === true;

  // Collect credential refs from this node
  const credentials: CredentialRef[] = Object.entries(raw.credentials ?? {}).map(
    ([credType, credValue]) => ({
      type: credType,
      name: credValue?.name ?? credType,
    })
  );

  // Emit warnings
  if (category === "unknown") {
    warnings.push({
      nodeId: id,
      nodeName: name,
      nodeType: type,
      reason: "unknown_node_type",
      detail: `Node type "${type}" has no category mapping. A stub will be emitted.`,
    });
  }

  if (credentials.length > 0) {
    warnings.push({
      nodeId: id,
      nodeName: name,
      nodeType: type,
      reason: "credential_reference",
      detail: `Node uses credentials: ${credentials.map((c) => `${c.type}(${c.name})`).join(", ")}. Add to credentials.example.env.`,
    });
  }

  if (category === "webhook") {
    warnings.push({
      nodeId: id,
      nodeName: name,
      nodeType: type,
      reason: "webhook_trigger",
      detail: `Webhook trigger detected. Mapped to OpenClaw native webhook support.`,
    });
  }

  if (category === "database") {
    warnings.push({
      nodeId: id,
      nodeName: name,
      nodeType: type,
      reason: "database_node",
      detail: `Database node detected. Transpiler will attempt bash CLI fallback (psql/sqlite3); a TODO stub will be emitted if not possible.`,
    });
  }

  if (type === "n8n-nodes-base.code") {
    warnings.push({
      nodeId: id,
      nodeName: name,
      nodeType: type,
      reason: "code_execution_node",
      detail:
        "Code node detected. Generated output must be manually reviewed for runtime behavior and security.",
    });
  }

  if (type.startsWith("@n8n/n8n-nodes-langchain")) {
    warnings.push({
      nodeId: id,
      nodeName: name,
      nodeType: type,
      reason: "ai_agent_node",
      detail:
        "AI/LangChain node detected. Review model/tool calls, prompts, and data handling before production use.",
    });
  }

  if (hasExpressions) {
    warnings.push({
      nodeId: id,
      nodeName: name,
      nodeType: type,
      reason: "expression_present",
      detail: `Node parameters contain n8n expressions (={{...}}). These require runtime resolution and will be annotated in the generated skill.`,
    });
  }

  checkRequiredParams(raw, warnings);

  return {
    id,
    name,
    type,
    category,
    parameters,
    hasExpressions,
    disabled,
    credentials,
    raw,
  };
}

// ---------------------------------------------------------------------------
// Edge parsing
//
// n8n stores connections keyed by SOURCE NODE NAME (not id).
// We resolve to ids using the name→id map built from the node list.
// ---------------------------------------------------------------------------

function parseEdges(
  raw: N8nWorkflowJson,
  nodeIdByName: Map<string, string>,
  nodeByName: Map<string, IRNode>,
  warnings: IRWarning[]
): IREdge[] {
  const edges: IREdge[] = [];
  const connections = raw.connections ?? {};

  /** Resolve a node reference, attempting fuzzy repair for unknown names. */
  const resolveRef = (
    refName: string,
    role: "source" | "target"
  ): { id: string } | undefined => {
    const direct = nodeIdByName.get(refName);
    if (direct !== undefined) return { id: direct };
    const repairedName = fuzzyRepairTarget(refName, nodeIdByName);
    if (repairedName !== undefined) {
      const repairedNode = nodeByName.get(repairedName)!;
      warnings.push({
        nodeId: repairedNode.id,
        nodeName: refName,
        nodeType: repairedNode.type,
        reason: "repaired_edge",
        detail: `Connection referenced unknown ${role} node "${refName}" — auto-repaired to "${repairedName}". Verify this is correct.`,
      });
      return { id: repairedNode.id };
    }
    return undefined;
  };

  for (const [sourceName, outputMap] of Object.entries(connections)) {
    const source = resolveRef(sourceName, "source");
    if (source === undefined) {
      warnings.push({
        nodeId: "unknown",
        nodeName: sourceName,
        nodeType: "unknown",
        reason: "dangling_edge",
        detail: `Connection references unknown source node "${sourceName}". Edge skipped.`,
      });
      continue;
    }
    const sourceNodeId = source.id;

    for (const [connType, outputs] of Object.entries(outputMap)) {
      if (outputs === undefined) continue;
      outputs.forEach((outputTargets, outputIndex) => {
        for (const target of outputTargets ?? []) {
          const targetName =
            typeof target.node === "string" ? target.node : String(target.node);
          const resolved = resolveRef(targetName, "target");
          if (resolved === undefined) {
            warnings.push({
              nodeId: "unknown",
              nodeName: targetName,
              nodeType: "unknown",
              reason: "dangling_edge",
              detail: `Connection references unknown target node "${targetName}". Edge skipped.`,
            });
            continue;
          }

          edges.push({
            sourceNodeId,
            targetNodeId: resolved.id,
            sourceOutputIndex: outputIndex,
            targetInputIndex: target.index ?? 0,
            connectionType: connType,
          });
        }
      });
    }
  }

  return edges;
}

// ---------------------------------------------------------------------------
// Public parse function
// ---------------------------------------------------------------------------

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

/**
 * Parse a raw n8n workflow JSON object into a WorkflowIR.
 *
 * @throws {ParseError} if the input is structurally invalid.
 */
export function parse(raw: unknown): WorkflowIR {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ParseError("Workflow input must be a JSON object.");
  }

  const workflow = raw as N8nWorkflowJson;

  if (!workflow.name) {
    throw new ParseError('Workflow JSON is missing required field "name".');
  }

  if (!Array.isArray(workflow.nodes)) {
    throw new ParseError('Workflow JSON is missing required field "nodes" (must be an array).');
  }

  const warnings: IRWarning[] = [];

  // Parse nodes (stickyNote nodes are annotation-only — filter them out)
  const nodes: IRNode[] = workflow.nodes
    .filter((n) => n.type !== "n8n-nodes-base.stickyNote")
    .map((n) => parseNode(n, warnings));

  // Build name → id lookup for edge resolution.
  // If duplicate names exist, warn and keep the first occurrence.
  const nodeIdByName = new Map<string, string>();
  for (const n of nodes) {
    if (nodeIdByName.has(n.name)) {
      warnings.push({
        nodeId: n.id,
        nodeName: n.name,
        nodeType: n.type,
        reason: "unsupported_parameter",
        detail: `Duplicate node name "${n.name}". Edges referencing this name will resolve to the first occurrence.`,
      });
      continue;
    }
    nodeIdByName.set(n.name, n.id);
  }

  // Parse edges (nodeByName keeps first occurrence, matching nodeIdByName)
  const nodeByName = new Map<string, IRNode>();
  for (const n of nodes) {
    if (!nodeByName.has(n.name)) nodeByName.set(n.name, n);
  }
  const edges = parseEdges(workflow, nodeIdByName, nodeByName, warnings);

  // Derive trigger type from nodes
  const triggerType = deriveTriggerType(nodes);
  const quality = assessIRQuality(warnings, triggerType);

  // Collect all credential refs (deduplicated)
  const credentialRefs = dedupeCredentials(nodes.flatMap((n) => n.credentials));

  return {
    name: toKebabCase(workflow.name),
    displayName: workflow.name,
    triggerType,
    nodes,
    edges,
    credentialRefs,
    warnings,
    quality,
    raw,
  };
}
