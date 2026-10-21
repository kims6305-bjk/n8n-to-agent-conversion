# Architecture

## Pipeline

```
Input
  ├── Local file   → src/adapters/file.ts  ─┐
  └── n8n REST API → src/adapters/api.ts   ─┤
                                             ▼
                                    src/parse/parser.ts
                                    (WorkflowIR)
                                             │
                                             ▼
                                    src/transpile/transpile.ts
                                    ├── deterministic/linear-http-chain.ts (template, no LLM)
                                    ├── prompt.ts   (IR → LLM messages)
                                    ├── llm.ts      (API call)
                                    ├── output-parser.ts (extract blocks)
                                    └── validate.ts (tsc --noEmit)
                                             │
                                      pass / retry / draft
                                             │
                                             ▼
                                    src/package/package.ts
                                    ~/.openclaw/workspace/skills/<name>/
                                    ├── SKILL.md
                                    ├── skill.ts
                                    ├── credentials.example.env
                                    ├── warnings.json
                                    └── skill-meta.json
```

## WorkflowIR — the central contract

`src/ir/types.ts` defines `WorkflowIR`. Everything downstream depends on this
shape. The parse stage produces it; the transpile and package stages consume it.
The `raw` field on both `WorkflowIR` and `IRNode` preserves the original JSON
verbatim — it is used only for stub generation and debugging, never mutated.

## Node categorization

`src/parse/categorize.ts` maps n8n type strings to `NodeCategory` values via
an exact lookup table and a prefix-based fallback. The category determines:

- Which warning reason is emitted
- How the LLM prompt flags the node (`UNKNOWN_NODE`, `DATABASE_NODE`, etc.)
- Which graceful-degradation strategy the LLM is prompted to apply

`categorizeNodeWithSource()` records whether the match came from `EXACT_MAP`, `PREFIX_MAP`, the `*Trigger` suffix rule, or `unknown`. The generated **[node coverage dashboard](node-coverage.md)** (`npm run coverage:nodes`) lists every node type used in `test-fixtures/` and how it was resolved.

## Deterministic transpilation

If the workflow matches a supported **deterministic template** in `src/transpile/deterministic/`, `transpile()` emits `SKILL.md` and the implementation file and validates with `tsc` **without calling the LLM**. A `transpileWarnings` entry with reason `deterministic_transpile` is added. All deterministic templates emit plain JavaScript (no TypeScript-only syntax), so the same output works for both the OpenClaw (`skill.ts`) and Claude Code (`scripts/run.js`) targets; validation runs in JS mode (`allowJs` + `checkJs`, JSDoc types satisfy `noImplicitAny`).

Supported shapes:

- **Linear HTTP** (`linear-http-chain.ts`): trigger (`schedule` / `manual` / `cron` / `interval` / `start` / **`webhook`**) → optional **`noOp` / `set` (static only)** → one or more **`httpRequest`** nodes, each `GET` with a static URL, single `main` output index `0` throughout.
- **IF + HTTP** (`linear-http-chain.ts`): same trigger and optional pass-through prefix → **`if`** with a single string-equals condition on `={{ $json.field[.nested]* }}` vs a static `rightValue` → **true** branch: optional pass-through then the same HTTP GET chain; **false** branch: a single **`noOp`** sink. Generated code reads JSON from stdin, evaluates the condition, then runs the GETs or exits after a skip message.
- **Notify chain** (`notify-chain.ts`): trigger → optional **`set` / `noOp`** prefix → optional **`if`** (single string equals/not-equals on a resolvable `={{…}}` vs a static value) → optional **`set`** nodes → sender (**`slack`** `chat.postMessage`, **`telegram`** `sendMessage`, or **`httpRequest`** `POST`/`PUT`/`PATCH` with resolved URL/body); the non-sender IF branch must be a single **`noOp`** sink. n8n expressions in conditions and assignments are resolved deterministically by `expressions.ts` (`pick(obj, path)` helpers); anything unresolvable falls back to the LLM path.

To always use the LLM (e.g. tests), set env `N8N_TO_AGENT_FORCE_LLM=1` or pass `{ forceLlm: true }` as the second argument to `transpile()` (see `TranspileOptions` in `transpile.ts`).

## Sub-workflows (Execute Workflow nodes)

n8n's Execute Workflow node calls another workflow by id/name (or embeds it for
`source=localFile`). `src/subworkflows/` resolves these:

- `index.ts` — `loadWorkflowIndex(dir)` indexes every `*.json` in `--workflows-dir`
  by id and name; `extractSubworkflowRef()` reads `workflowId`, resourceLocator
  `workflow`, or inline `workflowJson`; `buildSubworkflowGraph()` walks the
  dependency tree from the entry workflow with cycle detection and depth guard.
- `orchestrate.ts` — `planAndConvertSubworkflows()` converts each reachable child
  (leaves first): deterministic notify template first, then LLM (if configured),
  else a loud stub that exits 1. Cyclic references always become stubs.

Each child is packaged as `workflows/<slug>/run.js` (always plain JS) +
`workflows/<slug>/SKILL.md`. The child contract is: one JSON object on stdin →
the resulting JSON object on stdout, non-zero exit on error. The parent invokes
it via a `runSubworkflow(slug, data)` helper (spawned `node` child process);
the notify-chain template supports Execute Workflow nodes as middle steps, and
the LLM prompt gets a "Sub-workflows" section with the exact spawn snippet.

Unresolved references (no `--workflows-dir`, unknown id/name, parse failure)
produce `subworkflow_unresolved` / `subworkflow_no_index` warnings and are
described to the LLM so it can implement the logic inline with a TODO.

## LLM validation loop

```
Attempt 1
  callLLM(buildTranspilePrompt(ir))
    │
    ├── parseLLMOutput()  ── fails? → TranspileError (no retry)
    │
    └── validateTypeScript(skill.ts)
          │
          ├── valid → write to live dir, status = "success"
          │
          └── invalid
                │
                Attempt 2
                callLLM(buildRetryPrompt(..., tscError))
                  │
                  ├── valid → write to live dir, status = "success"
                  │
                  └── invalid → write to draft/, status = "draft"
```

The retry prompt includes the full compiler error from attempt 1. This is the
single most effective intervention for fixing generated TypeScript — the LLM
can see exactly what went wrong.

## Prompt versioning and eval harness

Prompt evolution is tracked with a version marker in the system prompt:

- `src/transpile/prompt.ts` exports `PROMPT_VERSION`
- `buildTranspilePrompt()` prefixes the system message with
  `Prompt-Version: <version>`

Evaluation is fixture-based (`test-fixtures/*.json`) and lives in `src/evals/`:

- `prompt-eval.ts` builds a deterministic report with per-fixture metrics
- `run-prompt-eval.ts` prints or writes the report JSON
- `transpile-quality-eval.ts` simulates first/second-attempt quality scenarios
  and reports parseability, retry usage, and outcome distribution
- `prompt-eval.test.ts` validates report consistency and (optionally) exact
  baseline parity when `docs/prompt-evals/prompt-v1-baseline.json` exists
- `transpile-quality-eval.test.ts` compares to
  `docs/prompt-evals/transpile-quality-v1-baseline.json` when present and when
  `tscAvailable` matches the baseline (so environments without `tsc` do not
  fail the snapshot)

This keeps prompt changes measurable and prevents accidental drift.

## Golden transpile snapshots

`test-fixtures/golden-transpile/<workflow-stem>/` stores expected `SKILL.md` and
`skill.ts` for each representative workflow JSON. Tests mock `callLLM` to return
exactly those bodies and assert `transpile()` output matches after
`parseLLMOutput` — guarding the fenced-block parser and transpile wiring without
a real LLM.

## tsc validation

`src/transpile/validate.ts` writes the generated `skill.ts` to a temp directory
alongside a minimal `tsconfig.json` and runs the compiler via
`node <typescript>/lib/tsc.js --project tsconfig.json` (not `bin/tsc` directly).
On Windows, spawning `node_modules/typescript/bin/tsc` is unreliable because it
is a Unix shebang script, not a native executable. The tsconfig references our
own `node_modules/@types/node` so the generated code can use Node.js built-ins
without the user needing a global `@types/node`.

`typescript` is a runtime dependency (not devDependency) because `tsc` is
invoked at runtime. Making it a `peerDependency` would silently break validation
for users without a global TypeScript install.

## Output directory layout

```
~/.openclaw/workspace/skills/
  <workflow-name>/            ← ir.name (kebab-case of displayName)
    SKILL.md                  ← always written for live status
    skill.ts                  ← always written for live status
    credentials.example.env   ← only if credentialRefs.length > 0, live only
    warnings.json             ← always written (both live and draft)
    skill-meta.json           ← provenance: tool version, ISO time, workflow fingerprint (sha256 of canonical raw JSON), transpile status, optional source + prompt version
    draft/                    ← only exists when status === "draft"
      SKILL.md
      skill.ts
```

## Graceful degradation table

| Situation | Warning reason | Transpiler instruction |
|---|---|---|
| No category match | `unknown_node_type` | Emit a TODO stub with original node JSON |
| Credential reference | `credential_reference` | Generate `credentials.example.env` placeholder |
| Webhook trigger | `webhook_trigger` | Map to OpenClaw native webhook |
| Database node | `database_node` | Attempt bash CLI fallback (psql/sqlite3) |
| n8n expression | `expression_present` | Annotate as requiring runtime resolution |
| Unknown edge target | `unsupported_parameter` | Skip edge, warn |
