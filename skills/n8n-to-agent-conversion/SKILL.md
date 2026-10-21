---
name: n8n_to_agent
description: Convert an n8n workflow JSON export into a runnable Hermes skill (SKILL.md + scripts/run.js). Use when the user wants to move an n8n automation into the agent.
metadata: {"hermes":{"tags":["n8n","automation","conversion"]},"openclaw":{"requires":{"bins":["node","n8n-to-agent"]},"emoji":"🔄"}}
---

# n8n-to-agent

Turns an [n8n](https://n8n.io) workflow export into a skill under `~/.hermes/skills/<name>/`.

## When to use

- The user has an n8n workflow `.json` export or n8n API access and wants it to run as an agent skill.
- The user says "convert my n8n workflow", "turn this automation into a skill", or "import from n8n".

## Requirements

- `n8n-to-agent` on PATH (`npm install -g .` from this repo), Node.js ≥ 20
- Only needed if no deterministic template fits: `export LLM_PROVIDER=hermes` (or `claude`). This reuses your existing OAuth login, so no API key is needed. Check it with `n8n-to-agent check-llm`.

## Usage

```bash
n8n-to-agent convert {workflow_file}
n8n-to-agent convert {workflow_file} --workflows-dir {dir_with_sub_workflows}
n8n-to-agent convert --n8n-url {n8n_base_url} --api-key {n8n_api_key} --workflow-id {id}
```

Add `--target claude-code --output-dir .claude/skills` for Claude Code, or `--target openclaw` for OpenClaw.

## After conversion

1. Read `warnings.json`. It lists every stubbed or degraded node, so review those parts by hand.
2. If `credentials.example.env` was generated, copy it to `credentials.env` and fill in the values.
3. Start a new Hermes session so the skill is picked up, then test it with a sample payload: `echo '{}' | node scripts/run.js`.

## Notes

- Deterministic templates (notify chains, linear HTTP chains, `={{ }}` expressions) need no LLM.
- Sub-workflows become `workflows/<slug>/run.js` (stdin/stdout JSON) at any depth.
- LLM output must pass `tsc`. If it still fails after one retry, the output goes to `draft/`.
