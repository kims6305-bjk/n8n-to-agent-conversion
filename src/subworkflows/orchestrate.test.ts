import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFile, writeFile, mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { loadFromFile } from "../adapters/file.js";
import { parse } from "../parse/parser.js";
import { transpile } from "../transpile/transpile.js";
import { packageSkill } from "../package/package.js";
import { loadWorkflowIndex } from "./index.js";
import { planAndConvertSubworkflows } from "./orchestrate.js";

const FIX_DIR = "test-fixtures/subworkflows";

// Captured POST bodies per path.
const received: Map<string, unknown[]> = new Map();
let server: Server;
let port = 0;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = "";
    req.on("data", (d: Buffer) => { s += d.toString(); });
    req.on("end", () => resolve(s));
    req.on("error", reject);
  });
}

beforeAll(async () => {
  server = createServer(async (req, res: ServerResponse) => {
    const body = await readBody(req);
    const path = (req.url ?? "/").split("?")[0]!;
    const arr = received.get(path) ?? [];
    try {
      arr.push(JSON.parse(body));
    } catch {
      arr.push(body);
    }
    received.set(path, arr);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Copy fixtures to a temp dir with the test server's port filled in. */
async function makeIndexDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sw-index-"));
  for (const f of ["sw-child-echo.json", "sw-parent.json", "sw3-mid.json", "sw3-parent.json"]) {
    const raw = await readFile(join(FIX_DIR, f), "utf-8");
    await writeFile(join(dir, f), raw.replaceAll("127.0.0.1:0", `127.0.0.1:${port}`), "utf-8");
  }
  return dir;
}

function spawnNode(script: string, stdin: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

describe("planAndConvertSubworkflows()", () => {
  it("converts the child deterministically and wires the parent", async () => {
    const dir = await makeIndexDir();
    const { index } = await loadWorkflowIndex(dir);
    const raw = await loadFromFile(join(dir, "sw-parent.json"));
    const ir = parse(raw);

    const plan = await planAndConvertSubworkflows(raw, ir, index, { target: "claude-code" });
    expect(plan.childrenOutputs).toHaveLength(1);
    const child = plan.childrenOutputs[0]!;
    expect(child.slug).toBe("child-echo");
    expect(child.stub).toBe(false);
    expect(child.implJs).toContain("JSON.stringify(data)");
    expect(plan.nodeToSlug.get("p3")).toBe("child-echo");
    expect(plan.unresolved).toEqual([]);

    // Parent goes through the deterministic notify template with the exec step.
    const subInfo = {
      nodeToSlug: plan.nodeToSlug,
      children: plan.children,
      unresolved: plan.unresolved,
    };
    const res = await transpile(ir, { target: "claude-code", subworkflows: subInfo });
    expect(res.debug.path).toBe("deterministic");
    expect(res.output.skillTs).toContain('runSubworkflow("child-echo", data)');
  }, 60_000);

  it("marks cyclic children as stubs", async () => {
    const { index } = await loadWorkflowIndex(FIX_DIR);
    const raw = await loadFromFile(join(FIX_DIR, "sw-cycle-a.json"));
    const ir = parse(raw);
    const plan = await planAndConvertSubworkflows(raw, ir, index, { target: "claude-code" });
    expect(plan.warnings.some((w) => w.reason === "subworkflow_cycle")).toBe(true);
    // Both cycle participants (A and B) become loud stubs.
    expect(plan.childrenOutputs).toHaveLength(2);
    for (const c of plan.childrenOutputs) {
      expect(c.stub).toBe(true);
      expect(c.implJs).toContain("is a stub");
    }
  }, 60_000);

  it("reports unresolvable references without an index", async () => {
    const raw = await loadFromFile(join(FIX_DIR, "sw-parent-missing.json"));
    const ir = parse(raw);
    const plan = await planAndConvertSubworkflows(raw, ir, null, { target: "claude-code" });
    expect(plan.childrenOutputs).toEqual([]);
    expect(plan.unresolved).toHaveLength(1);
    expect(plan.unresolved[0]!.nodeName).toBe("Call Ghost");
    expect(plan.warnings.some((w) => w.reason === "subworkflow_no_index")).toBe(true);
  });
});

describe("end-to-end: parent spawns child", () => {
  it("runs parent → child → HTTP and verifies both calls", async () => {
    received.clear();
    const dir = await makeIndexDir();
    const outDir = await mkdtemp(join(tmpdir(), "sw-pkg-"));
    const { index } = await loadWorkflowIndex(dir);
    const raw = await loadFromFile(join(dir, "sw-parent.json"));
    const ir = parse(raw);

    const plan = await planAndConvertSubworkflows(raw, ir, index, { target: "claude-code" });
    const subInfo = {
      nodeToSlug: plan.nodeToSlug,
      children: plan.children,
      unresolved: plan.unresolved,
    };
    const res = await transpile(ir, { target: "claude-code", subworkflows: subInfo });
    expect(res.status).toBe("success");

    const pkg = await packageSkill(ir, res.output, [...ir.warnings, ...plan.warnings], res.status, {
      outputBase: outDir,
      target: "claude-code",
      force: true,
      subworkflows: plan.childrenOutputs,
    });
    expect(pkg.filesWritten).toContain(join("workflows", "child-echo", "run.js"));
    expect(pkg.filesWritten).toContain(join("workflows", "child-echo", "SKILL.md"));

    const parentScript = join(outDir, "parent-flow", "scripts", "run.js");
    const r = await spawnNode(parentScript, "{}");
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");

    expect(received.get("/child")).toEqual([{ echoed: "hello" }]);
    expect(received.get("/parent")).toEqual([{ got: "hello" }]);
  }, 90_000);
});

describe("end-to-end: parent → mid → leaf (3 levels)", () => {
  it("nested child resolves sibling workflows from the skill root", async () => {
    received.clear();
    const dir = await makeIndexDir();
    const outDir = await mkdtemp(join(tmpdir(), "sw3-pkg-"));
    const { index } = await loadWorkflowIndex(dir);
    const raw = await loadFromFile(join(dir, "sw3-parent.json"));
    const ir = parse(raw);

    const plan = await planAndConvertSubworkflows(raw, ir, index, { target: "claude-code" });
    expect(plan.childrenOutputs.map((c) => c.slug).sort()).toEqual(["child-echo", "mid-flow"]);
    const subInfo = { nodeToSlug: plan.nodeToSlug, children: plan.children, unresolved: plan.unresolved };
    const res = await transpile(ir, { target: "claude-code", subworkflows: subInfo });
    expect(res.status).toBe("success");

    await packageSkill(ir, res.output, [...ir.warnings, ...plan.warnings], res.status, {
      outputBase: outDir,
      target: "claude-code",
      force: true,
      subworkflows: plan.childrenOutputs,
    });

    const r = await spawnNode(join(outDir, "nested-parent-flow", "scripts", "run.js"), "{}");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(received.get("/child")).toEqual([{ echoed: "hello" }]);
    expect(received.get("/mid")).toEqual([{ echoed: "hello" }]);
    expect(received.get("/parent")).toEqual([{ got: "hello" }]);
  }, 90_000);
});
