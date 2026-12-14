# n8n-to-agent-conversion

**English** | [한국어](README.ko.md)

> **TL;DR** — What: a CLI that converts an exported n8n workflow into a Hermes skill (`SKILL.md` + plain Node.js `scripts/run.js`) that runs without an n8n server; Claude Code and OpenClaw layouts are also available.
> For: people who already run an agent like Hermes and want their n8n automations as skills the agent can read, call and fix.
> Bottom line: common patterns are translated deterministically by code, only the rest goes to an LLM through an agent CLI you are already logged into (no API key, no tools), and every stubbed or degraded node is listed in `warnings.json`; review it before running.

![n8n workflow → agent skill](docs/images/overview.png)

Turn an exported n8n workflow into a **Hermes skill** you can run without an n8n server.

```bash
n8n-to-agent convert my-workflow.json
# → ~/.hermes/skills/my-workflow/SKILL.md + scripts/run.js
```

[![License: Source-available NC](https://img.shields.io/badge/License-Source--available%20NC-orange.svg)](LICENSE)

## Why

If you already run an agent like Hermes, your n8n automations work better as skills the agent can read, call and fix. That means one runtime instead of two, and no separate server to keep alive. Porting them by hand is slow and easy to get wrong. This CLI does the mechanical part and tells you exactly what it couldn't convert.

## How it works

- **Deterministic first.** Notify chains (trigger → set/IF → Slack/Telegram/HTTP), linear HTTP chains and `={{ }}` expressions are translated by code, not by a model. The output is the same every time and costs nothing.
- **LLM only for the rest.** Anything a template can't handle goes to an LLM. The generated code must pass `tsc`. If it fails, the compiler error goes back to the model for one retry. If it still fails, the output is written to `draft/`.
- **Sub-workflows.** Execute Workflow nodes become separate scripts under `workflows/<slug>/run.js`, called over stdin/stdout JSON. This works at any depth (parent → child → grandchild), and cycles become loud stubs.
- **Nothing hidden.** Every node that was stubbed or degraded is listed in `warnings.json`.

## Quick start

```bash
git clone https://github.com/kims6305-bjk/n8n-to-agent-conversion.git
cd n8n-to-agent-conversion
npm install && npm run build
npm install -g .            # optional: puts `n8n-to-agent` on PATH

export LLM_PROVIDER=hermes  # only needed when a template doesn't fit
n8n-to-agent check-llm      # one tiny request through your Hermes login
n8n-to-agent convert workflow.json
```

Then start a new Hermes session so it picks up the new skill.

## LLM access: OAuth, no API key

The converter calls an agent CLI you are **already logged into**, so your existing subscription pays and you never have to paste an API key anywhere.

| `LLM_PROVIDER` | Runs | Login it uses |
|---|---|---|
| `hermes` (recommended) | `hermes --safe-mode chat --oneshot -t todo` | provider + model from your `~/.hermes/config.yaml` |
| `claude` | `claude -p --tools ""` | your Claude Code login |
| `openai` (legacy) | OpenAI-compatible HTTP | `LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL` |

**No tools.** The prompt contains workflow JSON you may not have written, so the agent runs with no terminal, file or MCP tools. That way a prompt-injected workflow can't run commands on your machine. This was checked with an injection probe for both providers.

`LLM_MODEL` is optional (passed as `-m` / `--model`). For `hermes`, `LLM_HERMES_PROVIDER` overrides the provider read from the config. An OAuth call takes longer than a bare API call (about 90 s for a 6-node workflow in testing), so the timeout for these providers is at least 300 s. See [`.env.example`](.env.example).

## Output

```
~/.hermes/skills/<workflow-name>/
├── SKILL.md                  # name + description frontmatter, usage
├── scripts/run.js            # plain Node.js ≥ 20, no dependencies
├── workflows/<slug>/run.js   # one per sub-workflow (if any)
├── credentials.example.env   # env var placeholders (if credentials are used)
├── warnings.json             # every stubbed / degraded node
└── skill-meta.json           # tool version, workflow fingerprint, status
```

| `--target` | Layout | Default location |
|---|---|---|
| `hermes` (default) | `SKILL.md` + `scripts/run.js` | `~/.hermes/skills` |
| `claude-code` | same as hermes | `~/.openclaw/workspace/skills` — pass `--output-dir` (e.g. `.claude/skills`) |
| `openclaw` | `SKILL.md` + `skill.ts` | `~/.openclaw/workspace/skills` |

## CLI

```bash
n8n-to-agent convert <file.json>                  # local export
n8n-to-agent convert --n8n-url <url> --api-key <key> --workflow-id <id>
n8n-to-agent check-llm                            # verify LLM access
```

| Flag | What it does |
|---|---|
| `--workflows-dir <dir>` | folder of workflow JSONs used to resolve Execute Workflow references |
| `--target <t>` | `hermes` (default), `claude-code`, `openclaw` |
| `--output-dir <dir>` | override the output base |
| `--force` | overwrite an existing skill |
| `--dry-run` | parse only: node summary and warnings, no LLM |
| `--inspect` | print the IR and the exact LLM prompt, then exit |
| `--debug-bundle` | write IR, prompts, raw LLM output and tsc results to `debug-bundle/` |
| `--verbose` | stream prompt, response and tsc output to stderr |

Environment: `N8N_TO_AGENT_FORCE_LLM=1` skips the templates. `DEBUG=n8n-to-agent` turns on structured logs.

## Limits

- **Review before running.** Code from an LLM can compile and still be logically wrong. `warnings.json` is your checklist.
- **Expressions.** Common `={{ }}` expressions are resolved: `$json`, `$node`, `$('Name')`, `$now`, `$env`. Others are reported, not guessed.
- **Credentials.** Only placeholders are generated. Put the real values in `credentials.env` yourself.
- **Node coverage.** 479 node types are mapped (see [docs/node-coverage.md](docs/node-coverage.md)). Unknown community nodes become stubs.
- **Shared state.** Sub-workflows that depend on state shared across workflows are not supported.
- **Workflow size.** Very large workflows (50+ nodes) can exceed a model's context.
- **Web UI and OAuth.** In the optional UI ([`web/`](web/)), the OAuth providers only work when the page is opened on the same machine as the server. Remote callers get `403`, because they would otherwise be spending the server owner's login. API-key presets work from anywhere.

## Development

```bash
npm run typecheck
npm test                  # 289 tests, including a parent → mid → leaf run
```

Architecture notes are in [docs/architecture.md](docs/architecture.md), and release notes in [CHANGELOG.md](CHANGELOG.md).

## FAQ

### How do I convert an n8n workflow into an AI agent skill?
Export the workflow JSON, build the CLI (`npm install && npm run build`) and run `n8n-to-agent convert workflow.json`; the skill is written to `~/.hermes/skills/<workflow-name>/`. Start a new Hermes session so it picks up the skill.

### Do I need an OpenAI API key?
No. With `LLM_PROVIDER=hermes` or `claude` the converter uses the agent CLI you are already logged into; an OpenAI-compatible HTTP provider remains only as a legacy option.

### Will every n8n node convert?
479 node types are mapped; unknown community nodes become stubs, uncommon expressions are reported rather than guessed, and very large workflows (50+ nodes) can exceed a model's context.

## Credits and license

Based on [just-claw-it/n8n-to-claw](https://github.com/just-claw-it/n8n-to-claw) (MIT). The n8n-to-claw portions stay under MIT ([LICENSES/MIT-n8n-to-claw.txt](LICENSES/MIT-n8n-to-claw.txt)). Everything else: Source-available, non-commercial — see [LICENSE](LICENSE) and [NOTICE](NOTICE). GitHub forks and pull requests are welcome; commercial use and redistribution outside a GitHub fork need written permission. Copies obtained before 2026-12-05 stay under MIT.
