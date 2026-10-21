// ---------------------------------------------------------------------------
// Sub-workflow support — index, reference resolution, dependency graph.
//
// n8n's Execute Workflow node calls another workflow by id/name (or embeds it
// for source=localFile). A single-file converter cannot resolve those, so the
// CLI accepts --workflows-dir: every *.json in it is indexed by id and name,
// the dependency graph is built from the entry workflow, cycles are detected,
// and each reachable child is converted to its own runnable script
// (workflows/<slug>/run.js, plain JS, stdin JSON in → stdout JSON out).
// ---------------------------------------------------------------------------

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, ParseError } from "../parse/parser.js";
import type { WorkflowIR, IRNode, IRWarning } from "../ir/types.js";

export const EXEC_WORKFLOW_TYPE = "n8n-nodes-base.executeWorkflow";
export const EXEC_WORKFLOW_TRIGGER_TYPE = "n8n-nodes-base.executeWorkflowTrigger";

/** Max recursion depth when walking the sub-workflow graph. */
export const MAX_SUBWORKFLOW_DEPTH = 10;

// ---------------------------------------------------------------------------
// Workflow index
// ---------------------------------------------------------------------------

export interface WorkflowIndexEntry {
  file: string;
  id: string | null;
  name: string;
  raw: unknown;
}

export interface WorkflowIndex {
  entries: WorkflowIndexEntry[];
  byId: Map<string, WorkflowIndexEntry>;
  byName: Map<string, WorkflowIndexEntry>;
}

function subWarning(
  nodeId: string,
  nodeName: string,
  reason: IRWarning["reason"],
  detail: string
): IRWarning {
  return {
    nodeId,
    nodeName,
    nodeType: EXEC_WORKFLOW_TYPE,
    reason,
    detail,
  };
}

/**
 * Load every *.json workflow in a directory and index by id and name.
 * Unparseable files produce warnings, not errors.
 */
export async function loadWorkflowIndex(
  dir: string
): Promise<{ index: WorkflowIndex; warnings: IRWarning[] }> {
  const warnings: IRWarning[] = [];
  const entries: WorkflowIndexEntry[] = [];
  const byId = new Map<string, WorkflowIndexEntry>();
  const byName = new Map<string, WorkflowIndexEntry>();

  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Cannot read --workflows-dir "${dir}": ${msg}`);
  }

  for (const f of files) {
    const file = join(dir, f);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file, "utf-8"));
    } catch {
      warnings.push({
        nodeId: "workflows-dir",
        nodeName: f,
        nodeType: "n8n-to-agent.workflows-dir",
        reason: "subworkflow_unresolved",
        detail: `Skipping "${f}" in --workflows-dir: not valid JSON.`,
      });
      continue;
    }
    const rec = raw as Record<string, unknown>;
    const name =
      typeof rec["name"] === "string" && rec["name"].length > 0
        ? rec["name"]
        : f.replace(/\.json$/i, "");
    const id =
      rec["id"] === undefined || rec["id"] === null ? null : String(rec["id"]);
    const entry: WorkflowIndexEntry = { file, id, name, raw };
    entries.push(entry);
    if (id !== null && !byId.has(id)) byId.set(id, entry);
    const lname = name.toLowerCase();
    if (!byName.has(lname)) byName.set(lname, entry);
  }

  return { index: { entries, byId, byName }, warnings };
}

// ---------------------------------------------------------------------------
// Reference extraction + resolution
// ---------------------------------------------------------------------------

/**
 * How an Execute Workflow node refers to its child:
 * - ref: id or name (n8n uses workflowId, or a resourceLocator `workflow`)
 * - inline: embedded workflow JSON (source=localFile)
 * - unresolvable: no usable reference
 */
export type SubworkflowRef =
  | { kind: "ref"; value: string; mode?: string }
  | { kind: "inline"; raw: unknown }
  | { kind: "unresolvable"; reason: string };

export function extractSubworkflowRef(node: IRNode): SubworkflowRef {
  const p = node.parameters as Record<string, unknown>;

  const rl = p["workflow"];
  if (rl !== null && typeof rl === "object" && !Array.isArray(rl)) {
    const rec = rl as Record<string, unknown>;
    const v = rec["value"];
    const mode = typeof rec["mode"] === "string" ? rec["mode"] : undefined;
    if (typeof v === "string" && v.length > 0) {
      return mode !== undefined ? { kind: "ref", value: v, mode } : { kind: "ref", value: v };
    }
  }
  if (typeof rl === "string" && rl.length > 0) {
    return { kind: "ref", value: rl };
  }

  const wid = p["workflowId"];
  if (typeof wid === "string" && wid.length > 0) {
    return { kind: "ref", value: wid };
  }
  if (typeof wid === "number") {
    return { kind: "ref", value: String(wid) };
  }

  const wj = p["workflowJson"];
  if (wj !== null && typeof wj === "object" && !Array.isArray(wj)) {
    return { kind: "inline", raw: wj };
  }

  return {
    kind: "unresolvable",
    reason:
      "Execute Workflow node has no workflowId/workflow reference and no embedded workflowJson.",
  };
}

/** Resolve a ref against the index: id first (unless mode=name), then name. */
export function resolveRefInIndex(
  ref: Extract<SubworkflowRef, { kind: "ref" }>,
  index: WorkflowIndex
): WorkflowIndexEntry | null {
  if (ref.mode !== "name") {
    const byId = index.byId.get(ref.value);
    if (byId !== undefined) return byId;
  }
  const byName = index.byName.get(ref.value.toLowerCase());
  return byName ?? null;
}

// ---------------------------------------------------------------------------
// Dependency graph
// ---------------------------------------------------------------------------

export interface SubworkflowEdge {
  nodeId: string;
  nodeName: string;
  /** Graph key of the child, or null when unresolvable. */
  childKey: string | null;
  unresolvedReason?: string;
}

export interface SubworkflowGraphNode {
  key: string;
  /** Index entry for id/name-resolved children; null for entry + inline. */
  entry: WorkflowIndexEntry | null;
  raw: unknown;
  ir: WorkflowIR;
  edges: SubworkflowEdge[];
  /** True when parse() failed — node exists but has no usable IR. */
  parseFailed: boolean;
}

export interface SubworkflowGraph {
  nodes: Map<string, SubworkflowGraphNode>;
  /** Each cycle as a list of graph keys, last element repeats the first. */
  cycles: string[][];
  /** Post-order traversal (leaves first), excluding "entry" and failed nodes. */
  order: string[];
}

export interface GraphBuildResult {
  graph: SubworkflowGraph;
  warnings: IRWarning[];
}

function execNodes(ir: WorkflowIR): IRNode[] {
  return ir.nodes.filter((n) => n.type === EXEC_WORKFLOW_TYPE && !n.disabled);
}

/**
 * Build the sub-workflow dependency graph starting at the entry workflow.
 * Detects cycles; unresolved references and parse failures become warnings.
 */
export function buildSubworkflowGraph(
  entryRaw: unknown,
  entryIr: WorkflowIR,
  index: WorkflowIndex | null
): GraphBuildResult {
  const warnings: IRWarning[] = [];
  const nodes = new Map<string, SubworkflowGraphNode>();
  const cycles: string[][] = [];
  const order: string[] = [];

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();

  const visit = (key: string, raw: unknown, entry: WorkflowIndexEntry | null, stack: string[]): void => {
    if ((color.get(key) ?? WHITE) !== WHITE) return;
    color.set(key, GRAY);
    stack.push(key);

    let ir: WorkflowIR | null = null;
    try {
      ir = key === "entry" ? entryIr : parse(raw);
    } catch (err: unknown) {
      const msg = err instanceof ParseError ? err.message : String(err);
      warnings.push(
        subWarning(
          key,
          entry?.name ?? key,
          "subworkflow_unresolved",
          `Could not parse sub-workflow "${entry?.name ?? key}": ${msg}`
        )
      );
    }

    const edges: SubworkflowEdge[] = [];
    const gnode: SubworkflowGraphNode = {
      key,
      entry,
      raw,
      ir: ir as WorkflowIR,
      edges,
      parseFailed: ir === null,
    };
    nodes.set(key, gnode);

    if (ir !== null) {
      if (stack.length > MAX_SUBWORKFLOW_DEPTH) {
        warnings.push(
          subWarning(
            key,
            entry?.name ?? key,
            "subworkflow_unresolved",
            `Sub-workflow depth exceeds ${MAX_SUBWORKFLOW_DEPTH}; treating deeper calls as unresolvable.`
          )
        );
      } else {
        for (const n of execNodes(ir)) {
          const ref = extractSubworkflowRef(n);
          let childKey: string | null = null;
          let unresolvedReason: string | undefined;
          if (ref.kind === "inline") {
            childKey = `inline:${key}:${n.id}`;
          } else if (ref.kind === "ref") {
            if (index === null) {
              unresolvedReason =
                "No --workflows-dir given, so the referenced workflow cannot be loaded.";
              warnings.push(subWarning(n.id, n.name, "subworkflow_no_index", unresolvedReason));
            } else {
              const target = resolveRefInIndex(ref, index);
              if (target === null) {
                unresolvedReason = `No workflow in --workflows-dir matches "${ref.value}".`;
                warnings.push(
                  subWarning(n.id, n.name, "subworkflow_unresolved", unresolvedReason)
                );
              } else {
                childKey =
                  target.id !== null ? `id:${target.id}` : `name:${target.name.toLowerCase()}`;
              }
            }
          } else {
            unresolvedReason = ref.reason;
            warnings.push(subWarning(n.id, n.name, "subworkflow_unresolved", unresolvedReason));
          }
          edges.push(
            unresolvedReason !== undefined
              ? { nodeId: n.id, nodeName: n.name, childKey, unresolvedReason }
              : { nodeId: n.id, nodeName: n.name, childKey }
          );
        }

        for (const e of edges) {
          if (e.childKey === null) continue;
          const ck = e.childKey;
          const c = color.get(ck) ?? WHITE;
          if (c === GRAY) {
            const start = stack.indexOf(ck);
            cycles.push([...stack.slice(start), ck]);
            warnings.push(
              subWarning(
                e.nodeId,
                e.nodeName,
                "subworkflow_cycle",
                `Circular sub-workflow reference: ${[...stack.slice(start), ck].join(" → ")}. ` +
                  `The child will be generated as a stub that fails loudly at runtime.`
              )
            );
            continue;
          }
          if (c === BLACK) continue;
          let childRaw: unknown;
          let childEntry: WorkflowIndexEntry | null;
          if (ck.startsWith("inline:")) {
            const srcNode = ir.nodes.find((x) => x.id === e.nodeId)!;
            const r = extractSubworkflowRef(srcNode);
            childRaw = r.kind === "inline" ? r.raw : null;
            childEntry = null;
          } else if (ck.startsWith("id:")) {
            childEntry = index!.byId.get(ck.slice(3)) ?? null;
            childRaw = childEntry?.raw ?? null;
          } else {
            childEntry = index!.byName.get(ck.slice(5)) ?? null;
            childRaw = childEntry?.raw ?? null;
          }
          if (childRaw === null || childRaw === undefined) continue;
          visit(ck, childRaw, childEntry, stack);
        }
      }
    }

    stack.pop();
    color.set(key, BLACK);
    if (key !== "entry" && !gnode.parseFailed) order.push(key);
  };

  visit("entry", entryRaw, null, []);

  return { graph: { nodes, cycles, order }, warnings };
}

/** Keys participating in any cycle. */
export function cyclicKeys(graph: SubworkflowGraph): Set<string> {
  const s = new Set<string>();
  for (const c of graph.cycles) for (const k of c) s.add(k);
  return s;
}

// ---------------------------------------------------------------------------
// Shared output types (also consumed by transpile/package/CLI)
// ---------------------------------------------------------------------------

export interface SubworkflowChildOutput {
  /** Directory slug: workflows/<slug>/run.js */
  slug: string;
  displayName: string;
  sourceWorkflowName: string;
  /** Child SKILL.md (paths relative to the skill root). */
  skillMd: string;
  /** Always plain JavaScript. */
  implJs: string;
  /** True when no real implementation could be generated. */
  stub: boolean;
}

export interface SubworkflowPromptChild {
  slug: string;
  displayName: string;
  /** Execute Workflow node name in the parent. */
  nodeName: string;
  stub: boolean;
}

/** What transpile()/prompt()/package() need to know about sub-workflows. */
export interface SubworkflowInfo {
  /** Entry-workflow Execute Workflow node id → child slug. */
  nodeToSlug: Map<string, string>;
  children: SubworkflowPromptChild[];
  unresolved: Array<{ nodeName: string; reason: string }>;
  /** True when the workflow being converted is itself a child (workflows/<slug>/run.js). */
  nested?: boolean;
}

export interface SubworkflowPlan extends SubworkflowInfo {
  childrenOutputs: SubworkflowChildOutput[];
  warnings: IRWarning[];
}

/** Kebab-case slug, unique within the given set. */
export function uniqueSlug(displayName: string, taken: Set<string>): string {
  let base =
    displayName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "subworkflow";
  if (base.length > 60) base = base.slice(0, 60).replace(/-+$/g, "");
  let slug = base;
  let i = 2;
  while (taken.has(slug)) {
    slug = `${base}-${i}`;
    i += 1;
  }
  taken.add(slug);
  return slug;
}
