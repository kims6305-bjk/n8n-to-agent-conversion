import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "../parse/parser.js";
import {
  loadWorkflowIndex,
  extractSubworkflowRef,
  resolveRefInIndex,
  buildSubworkflowGraph,
  uniqueSlug,
  EXEC_WORKFLOW_TYPE,
} from "./index.js";

const FIX_DIR = "test-fixtures/subworkflows";

async function loadRaw(name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(FIX_DIR, name), "utf-8"));
}

function execNodeIn(ir: ReturnType<typeof parse>, name: string) {
  const n = ir.nodes.find((x) => x.name === name);
  if (!n || n.type !== EXEC_WORKFLOW_TYPE) throw new Error(`no exec node ${name}`);
  return n;
}

describe("loadWorkflowIndex()", () => {
  it("indexes workflows by id and name", async () => {
    const { index, warnings } = await loadWorkflowIndex(FIX_DIR);
    expect(warnings).toEqual([]);
    expect(index.entries.length).toBe(8);
    expect(index.byId.get("2")?.name).toBe("Child Echo");
    expect(index.byName.get("child echo")?.id).toBe("2");
    expect(index.byName.get("cycle a")?.id).toBe("10");
  });

  it("throws a clear error for a missing directory", async () => {
    await expect(loadWorkflowIndex("test-fixtures/nope")).rejects.toThrow(
      "--workflows-dir"
    );
  });
});

describe("extractSubworkflowRef()", () => {
  it("reads workflowId", async () => {
    const ir = parse(await loadRaw("sw-parent.json"));
    const ref = extractSubworkflowRef(execNodeIn(ir, "Call Child Echo"));
    expect(ref).toEqual({ kind: "ref", value: "2" });
  });

  it("reads resourceLocator workflow refs", async () => {
    const ir = parse(await loadRaw("sw-parent-rl.json"));
    const ref = extractSubworkflowRef(execNodeIn(ir, "Call Child RL"));
    expect(ref).toEqual({ kind: "ref", value: "Child Echo", mode: "name" });
  });

  it("reads inline workflowJson", () => {
    const ref = extractSubworkflowRef({
      id: "x",
      name: "Call Inline",
      type: EXEC_WORKFLOW_TYPE,
      category: "flow",
      parameters: { workflowJson: { name: "Inline", nodes: [], connections: {} } },
      hasExpressions: false,
      disabled: false,
      credentials: [],
      raw: {},
    });
    expect(ref.kind).toBe("inline");
  });

  it("reports unresolvable when no reference exists", () => {
    const ref = extractSubworkflowRef({
      id: "x",
      name: "Call Nothing",
      type: EXEC_WORKFLOW_TYPE,
      category: "flow",
      parameters: {},
      hasExpressions: false,
      disabled: false,
      credentials: [],
      raw: {},
    });
    expect(ref.kind).toBe("unresolvable");
  });
});

describe("resolveRefInIndex()", () => {
  it("prefers id, falls back to name", async () => {
    const { index } = await loadWorkflowIndex(FIX_DIR);
    expect(resolveRefInIndex({ kind: "ref", value: "2" }, index)?.name).toBe("Child Echo");
    expect(resolveRefInIndex({ kind: "ref", value: "Child Echo" }, index)?.id).toBe("2");
    expect(
      resolveRefInIndex({ kind: "ref", value: "Child Echo", mode: "name" }, index)?.id
    ).toBe("2");
    expect(resolveRefInIndex({ kind: "ref", value: "999" }, index)).toBeNull();
  });
});

describe("buildSubworkflowGraph()", () => {
  it("resolves parent -> child with leaves-first order", async () => {
    const { index } = await loadWorkflowIndex(FIX_DIR);
    const raw = await loadRaw("sw-parent.json");
    const ir = parse(raw);
    const { graph, warnings } = buildSubworkflowGraph(raw, ir, index);
    expect(warnings).toEqual([]);
    expect(graph.cycles).toEqual([]);
    expect(graph.order).toEqual(["id:2"]);
    const entry = graph.nodes.get("entry")!;
    expect(entry.edges).toHaveLength(1);
    expect(entry.edges[0]!.childKey).toBe("id:2");
    expect(entry.edges[0]!.nodeId).toBe("p3");
  });

  it("resolves resourceLocator name refs", async () => {
    const { index } = await loadWorkflowIndex(FIX_DIR);
    const raw = await loadRaw("sw-parent-rl.json");
    const ir = parse(raw);
    const { graph, warnings } = buildSubworkflowGraph(raw, ir, index);
    expect(warnings).toEqual([]);
    expect(graph.nodes.get("entry")!.edges[0]!.childKey).toBe("id:2");
  });

  it("detects cycles", async () => {
    const { index } = await loadWorkflowIndex(FIX_DIR);
    const raw = await loadRaw("sw-cycle-a.json");
    const ir = parse(raw);
    const { graph, warnings } = buildSubworkflowGraph(raw, ir, index);
    expect(graph.cycles).toHaveLength(1);
    expect(warnings.some((w) => w.reason === "subworkflow_cycle")).toBe(true);
  });

  it("warns on unresolvable references", async () => {
    const { index } = await loadWorkflowIndex(FIX_DIR);
    const raw = await loadRaw("sw-parent-missing.json");
    const ir = parse(raw);
    const { graph, warnings } = buildSubworkflowGraph(raw, ir, index);
    expect(graph.order).toEqual([]);
    expect(warnings.some((w) => w.reason === "subworkflow_unresolved")).toBe(true);
    expect(graph.nodes.get("entry")!.edges[0]!.childKey).toBeNull();
  });

  it("warns when no index is given", async () => {
    const raw = await loadRaw("sw-parent.json");
    const ir = parse(raw);
    const { warnings } = buildSubworkflowGraph(raw, ir, null);
    expect(warnings.some((w) => w.reason === "subworkflow_no_index")).toBe(true);
  });

  it("handles nested children (grandchild before child)", async () => {
    // grandchild <- child <- parent, built inline via raw objects
    const grandchild = {
      id: "g1",
      name: "Grandchild",
      nodes: [
        { id: "t", name: "Trigger", type: "n8n-nodes-base.executeWorkflowTrigger", typeVersion: 1, position: [0, 0], parameters: {} },
      ],
      connections: {},
    };
    const childRaw = {
      id: "c1",
      name: "Child",
      nodes: [
        { id: "t", name: "Trigger", type: "n8n-nodes-base.executeWorkflowTrigger", typeVersion: 1, position: [0, 0], parameters: {} },
        { id: "e", name: "Call Grandchild", type: EXEC_WORKFLOW_TYPE, typeVersion: 1, position: [200, 0], parameters: { workflowId: "g1" } },
      ],
      connections: { Trigger: { main: [[{ node: "Call Grandchild", type: "main", index: 0 }]] } },
    };
    const { index } = await loadWorkflowIndex(FIX_DIR);
    // inject grandchild + child into a synthetic index
    const { entries, byId, byName } = index;
    entries.push({ file: "<test>", id: "g1", name: "Grandchild", raw: grandchild });
    byId.set("g1", entries[entries.length - 1]!);
    byName.set("grandchild", entries[entries.length - 1]!);
    entries.push({ file: "<test>", id: "c1", name: "Child", raw: childRaw });
    byId.set("c1", entries[entries.length - 1]!);
    byName.set("child", entries[entries.length - 1]!);

    const parentRaw = {
      id: "p0",
      name: "Top",
      nodes: [
        { id: "t", name: "Trigger", type: "n8n-nodes-base.manualTrigger", typeVersion: 1, position: [0, 0], parameters: {} },
        { id: "e", name: "Call Child", type: EXEC_WORKFLOW_TYPE, typeVersion: 1, position: [200, 0], parameters: { workflowId: "c1" } },
      ],
      connections: { Trigger: { main: [[{ node: "Call Child", type: "main", index: 0 }]] } },
    };
    const ir = parse(parentRaw);
    const { graph, warnings } = buildSubworkflowGraph(parentRaw, ir, index);
    expect(warnings).toEqual([]);
    expect(graph.order).toEqual(["id:g1", "id:c1"]);
  });
});

describe("uniqueSlug()", () => {
  it("kebab-cases and dedupes", () => {
    const taken = new Set<string>();
    expect(uniqueSlug("Child Echo", taken)).toBe("child-echo");
    expect(uniqueSlug("Child Echo", taken)).toBe("child-echo-2");
    expect(uniqueSlug("  Weird__Name!! ", taken)).toBe("weird-name");
  });
});
