// ---------------------------------------------------------------------------
// Sub-workflow orchestration — convert every reachable child workflow into
// its own runnable script (workflows/<slug>/run.js, plain JS).
//
// Strategy per child (leaves first):
//   1. deterministic template (no LLM) — preferred, always plain JS
//   2. LLM via transpile() with target claude-code (plain JS output)
//   3. loud stub that exits 1 (no LLM configured, or transpile failed)
// ---------------------------------------------------------------------------

import { transpile } from "../transpile/transpile.js";
import { tryDeterministicNotifyChain } from "../transpile/deterministic/notify-chain.js";
import { validateTypeScript } from "../transpile/validate.js";
import { loadLLMConfig, type LLMConfig } from "../transpile/llm.js";
import type { SkillTarget } from "../transpile/output-parser.js";
import type { IRWarning, WorkflowIR } from "../ir/types.js";
import {
  buildSubworkflowGraph,
  cyclicKeys,
  uniqueSlug,
  EXEC_WORKFLOW_TYPE,
  type SubworkflowPlan,
  type SubworkflowChildOutput,
  type SubworkflowInfo,
  type WorkflowIndex,
} from "./index.js";

export interface OrchestrateOptions {
  target: SkillTarget;
}

function tryLoadLlmConfig(): LLMConfig | undefined {
  try {
    return loadLLMConfig();
  } catch {
    return undefined;
  }
}

function stubWarning(slug: string, displayName: string, reason: string): IRWarning {
  return {
    nodeId: `subworkflow:${slug}`,
    nodeName: displayName,
    nodeType: EXEC_WORKFLOW_TYPE,
    reason: "subworkflow_stub",
    detail:
      `Sub-workflow "${displayName}" was packaged as a stub (workflows/${slug}/run.js): ${reason} ` +
      `Implement it manually or re-run with LLM_* configured.`,
  };
}

/** A stub that fails loudly instead of silently doing nothing. */
function buildStubJs(displayName: string, slug: string, reason: string): string {
  return `#!/usr/bin/env node
// ${displayName} — SUB-WORKFLOW STUB (n8n-to-agent)
// Could not be converted automatically: ${reason}
// Implement the real logic here, or re-run the converter with LLM access.
// Contract: read one JSON object on stdin, write the resulting JSON object to stdout.
const { readFileSync } = require("node:fs");
try {
  const raw = readFileSync(0, "utf-8").trim();
  if (raw) JSON.parse(raw);
} catch {
  console.error("error: invalid JSON on stdin");
  process.exit(1);
}
console.error(
  "error: sub-workflow " + ${JSON.stringify(displayName)} +
  " (workflows/" + ${JSON.stringify(slug)} + "/run.js) is a stub: " +
  ${JSON.stringify(reason)}
);
process.exit(1);
`;
}

function buildChildSkillMd(
  displayName: string,
  slug: string,
  parentDisplayName: string,
  stub: boolean,
  deterministic: boolean
): string {
  const how = stub
    ? "It is currently a **stub** — implement the real logic before use."
    : deterministic
      ? "It was generated deterministically (no LLM) from the n8n workflow."
      : "It was generated with LLM assistance from the n8n workflow.";
  return `---
name: ${slug}
description: "Sub-workflow \\"${displayName}\\" (called by \\"${parentDisplayName}\\")."
---

# ${displayName} (sub-workflow)

Sub-workflow of "${parentDisplayName}". ${how}

## Contract

Invoked as a child process: reads **one JSON object** on stdin (the caller's
data), writes the **resulting JSON object** to stdout, exits non-zero on error.

## Usage

\`\`\`bash
echo '{"key":"value"}' | node workflows/${slug}/run.js
\`\`\`
`;
}

/**
 * Resolve every Execute Workflow node reachable from the entry workflow and
 * convert each child to a runnable script. Returns the plan the parent's
 * transpile/package stages need.
 */
export async function planAndConvertSubworkflows(
  entryRaw: unknown,
  entryIr: WorkflowIR,
  index: WorkflowIndex | null,
  opts: OrchestrateOptions
): Promise<SubworkflowPlan> {
  const warnings: IRWarning[] = [];
  const nodeToSlug = new Map<string, string>();
  const childrenOutputs: SubworkflowChildOutput[] = [];
  const promptChildren: SubworkflowPlan["children"] = [];
  const unresolved: SubworkflowPlan["unresolved"] = [];
  void opts;

  const hasExec = entryIr.nodes.some(
    (n) => n.type === EXEC_WORKFLOW_TYPE && !n.disabled
  );
  if (!hasExec) {
    return { nodeToSlug, children: [], unresolved, childrenOutputs, warnings };
  }

  const { graph, warnings: graphWarnings } = buildSubworkflowGraph(entryRaw, entryIr, index);
  warnings.push(...graphWarnings);

  const entryNode = graph.nodes.get("entry")!;
  for (const e of entryNode.edges) {
    if (e.childKey === null && e.unresolvedReason !== undefined) {
      unresolved.push({ nodeName: e.nodeName, reason: e.unresolvedReason });
    }
  }

  const inCycle = cyclicKeys(graph);
  const takenSlugs = new Set<string>();
  const keyToSlug = new Map<string, string>();
  const llmConfig = tryLoadLlmConfig();

  // graph.order is leaves-first; entry is excluded.
  for (const key of graph.order) {
    const gnode = graph.nodes.get(key)!;
    const displayName = gnode.entry?.name ?? gnode.ir.displayName;
    const slug = uniqueSlug(displayName, takenSlugs);
    keyToSlug.set(key, slug);

    // Map this child's own Execute Workflow nodes to already-converted slugs.
    const childNodeToSlug = new Map<string, string>();
    for (const e of gnode.edges) {
      if (e.childKey === null) continue;
      const s = keyToSlug.get(e.childKey);
      if (s !== undefined) childNodeToSlug.set(e.nodeId, s);
    }

    const subInfo: SubworkflowInfo = {
      nodeToSlug: childNodeToSlug,
      children: [],
      unresolved: [],
      nested: true,
    };

    let implJs: string | null = null;
    let stub = false;
    let stubReason = "";
    let deterministic = false;

    if (inCycle.has(key)) {
      stub = true;
      stubReason = "circular sub-workflow reference detected";
    } else {
      // Deterministic first: the notify-chain template honors the child
      // contract (JSON object on stdin → JSON object on stdout). The linear
      // HTTP template is deliberately not tried for children — it prints raw
      // response bodies, which breaks the contract.
      const det = tryDeterministicNotifyChain(gnode.ir, {
        target: "claude-code",
        subworkflowSlugs: childNodeToSlug,
        nested: true,
      });
      if (det !== null) {
        const v = await validateTypeScript(det.skillTs, "js");
        if (v.valid) {
          implJs = det.skillTs;
          deterministic = true;
          warnings.push({
            nodeId: `subworkflow:${slug}`,
            nodeName: displayName,
            nodeType: EXEC_WORKFLOW_TYPE,
            reason: "deterministic_transpile",
            detail: `Sub-workflow "${displayName}" converted with the deterministic notify template (no LLM).`,
          });
        }
      }
      if (implJs === null && llmConfig !== undefined) {
        const res = await transpile(gnode.ir, {
          target: "claude-code",
          llmConfig,
          subworkflows: subInfo,
          forceLlm: true, // deterministic already tried above
        });
        warnings.push(...res.transpileWarnings);
        if (res.status === "success") {
          implJs = res.output.skillTs;
        } else {
          stub = true;
          stubReason = `transpile returned "${res.status}"${res.validationError ? `: ${res.validationError.slice(0, 160)}` : ""}`;
        }
      }
      if (implJs === null && !stub) {
        stub = true;
        stubReason = "no deterministic template matched and no LLM configured (set LLM_*)";
      }
    }

    if (stub || implJs === null) {
      stub = true;
      if (!stubReason) stubReason = "conversion failed";
      implJs = buildStubJs(displayName, slug, stubReason);
      warnings.push(stubWarning(slug, displayName, stubReason));
    }

    childrenOutputs.push({
      slug,
      displayName,
      sourceWorkflowName: displayName,
      skillMd: buildChildSkillMd(displayName, slug, entryIr.displayName, stub, deterministic),
      implJs,
      stub,
    });
    promptChildren.push({ slug, displayName, nodeName: "", stub });
  }

  // Wire entry nodes to their slugs (entry edges only).
  for (const e of entryNode.edges) {
    if (e.childKey === null) continue;
    const slug = keyToSlug.get(e.childKey);
    if (slug === undefined) continue;
    nodeToSlug.set(e.nodeId, slug);
    const pc = promptChildren.find((c) => c.slug === slug);
    if (pc) pc.nodeName = e.nodeName;
  }

  return { nodeToSlug, children: promptChildren, unresolved, childrenOutputs, warnings };
}
