// ---------------------------------------------------------------------------
// LLM client. Two ways in:
//   OAuth (recommended, no API key) — LLM_PROVIDER=hermes | claude
//     runs your already-logged-in agent CLI (`hermes -z`, `claude -p`), so the
//     subscription/OAuth login you use every day pays for the call.
//   API key (legacy) — LLM_PROVIDER=openai, or just set LLM_BASE_URL:
//     LLM_BASE_URL / LLM_API_KEY / LLM_MODEL for any OpenAI-compatible API.
// Shared:
//   LLM_MODEL         — optional for OAuth providers (passed as -m / --model)
//   LLM_TIMEOUT_MS    — per-request timeout in ms        (default: 60000)
//   LLM_MAX_RETRIES   — max retries on 429               (default: 3)
//   LLM_MAX_TOKENS    — max completion tokens per call    (default: 4096)
// ---------------------------------------------------------------------------

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { logger } from "../utils/logger.js";

/** "openai" = OpenAI-compatible HTTP + API key; the rest are OAuth agent CLIs. */
export type LLMProvider = "openai" | "hermes" | "claude";
const OAUTH_PROVIDERS = ["hermes", "claude"] as const;

export interface LLMConfig {
  /** Default "openai" (API key). OAuth CLIs ignore baseUrl/apiKey. */
  provider?: LLMProvider | undefined;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  /**
   * Max completion tokens per chat/completions request.
   * Lower values finish sooner on slow local models (risk: truncated SKILL.md/skill.ts).
   */
  maxOutputTokens?: number | undefined;
}

export interface LLMMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMResponse {
  content: string;
  tokensUsed?: number | undefined;
}

export class LLMError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number | undefined,
    public readonly body?: string | undefined
  ) {
    super(message);
    this.name = "LLMError";
  }
}

export function loadLLMConfig(): LLMConfig {
  const timeoutMs = parseInt(process.env["LLM_TIMEOUT_MS"] ?? "60000", 10);
  const maxRetries = parseInt(process.env["LLM_MAX_RETRIES"] ?? "3", 10);
  const providerEnv = process.env["LLM_PROVIDER"];
  if (providerEnv !== undefined && providerEnv !== "openai") {
    if (!(OAUTH_PROVIDERS as readonly string[]).includes(providerEnv)) {
      throw new LLMError(`LLM_PROVIDER must be "hermes", "claude" or "openai", got "${providerEnv}".`);
    }
    return {
      provider: providerEnv as LLMProvider,
      baseUrl: "",
      apiKey: "",
      model: process.env["LLM_MODEL"] ?? "",
      // agent CLIs are slower than a bare API call
      timeoutMs: isNaN(timeoutMs) ? 300_000 : Math.max(timeoutMs, 300_000),
      maxRetries: isNaN(maxRetries) ? 3 : maxRetries,
    };
  }

  const baseUrl = process.env["LLM_BASE_URL"];
  const apiKey = process.env["LLM_API_KEY"];
  const model = process.env["LLM_MODEL"];

  const missing: string[] = [];
  if (!baseUrl) missing.push("LLM_BASE_URL");
  if (!apiKey) missing.push("LLM_API_KEY");
  if (!model) missing.push("LLM_MODEL");

  if (missing.length > 0) {
    throw new LLMError(
      `No LLM configured. Recommended (OAuth, no API key): export LLM_PROVIDER=hermes  (or claude)\n` +
        `  API-key mode instead needs: ${missing.join(", ")} (see .env.example)`
    );
  }

  const maxTokRaw = parseInt(process.env["LLM_MAX_TOKENS"] ?? "4096", 10);
  const maxOutputTokens =
    Number.isFinite(maxTokRaw) && maxTokRaw > 0 ? Math.min(maxTokRaw, 128_000) : 4096;

  return {
    baseUrl: baseUrl!.replace(/\/$/, ""),
    apiKey: apiKey!,
    model: model!,
    timeoutMs: isNaN(timeoutMs) ? 60_000 : timeoutMs,
    maxRetries: isNaN(maxRetries) ? 3 : maxRetries,
    maxOutputTokens,
  };
}

export async function callLLM(
  config: LLMConfig,
  messages: LLMMessage[],
  opts: { maxTokens?: number | undefined; temperature?: number | undefined } = {}
): Promise<LLMResponse> {
  if (config.provider !== undefined && config.provider !== "openai") {
    return callOAuthCli(config, messages);
  }
  const url = `${config.baseUrl}/chat/completions`;
  let attempt = 0;

  const maxTokens = opts.maxTokens ?? config.maxOutputTokens ?? 4096;

  logger.debug("llm", "callLLM", {
    model: config.model,
    messages: messages.length,
    timeoutMs: config.timeoutMs,
    maxTokens,
  });

  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt++;
    logger.time(`llm-attempt-${attempt}`);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), config.timeoutMs);

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          messages,
          max_tokens: maxTokens,
          temperature: opts.temperature ?? 0.2,
        }),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      clearTimeout(timeoutId);
      const elapsed = logger.timeEnd(`llm-attempt-${attempt}`);
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout =
        err instanceof Error && err.name === "AbortError";

      if (isTimeout) {
        throw new LLMError(
          `LLM request timed out after ${elapsed}ms (LLM_TIMEOUT_MS=${config.timeoutMs}). ` +
            `Try increasing LLM_TIMEOUT_MS or using a faster model.`
        );
      }

      if (attempt < config.maxRetries) {
        const backoffMs = Math.min(1000 * 2 ** (attempt - 1), 16_000);
        logger.warn("llm", `network error: ${msg}, retrying in ${backoffMs}ms`, { attempt });
        await sleep(backoffMs);
        continue;
      }

      throw new LLMError(formatLlmNetworkFailureMessage(config.baseUrl, attempt, msg));
    } finally {
      clearTimeout(timeoutId);
    }

    const elapsed = logger.timeEnd(`llm-attempt-${attempt}`);
    logger.debug("llm", `response`, { status: response.status, elapsed });

    // Rate limited — honour Retry-After and back off
    if (response.status === 429) {
      const retryAfterHeader = response.headers.get("retry-after");
      const defaultBackoff = Math.min(1000 * 2 ** (attempt - 1), 32_000);
      const parsed = retryAfterHeader ? parseInt(retryAfterHeader, 10) * 1000 : NaN;
      const retryAfterMs = Number.isNaN(parsed) ? defaultBackoff : parsed;

      if (attempt >= config.maxRetries) {
        throw new LLMError(
          `LLM API rate limited after ${attempt} attempt(s). ` +
            `Try again in ${Math.ceil(retryAfterMs / 1000)}s, or reduce request frequency.`,
          429
        );
      }

      logger.warn("llm", `rate limited (429), retrying in ${retryAfterMs}ms`, {
        attempt,
        maxRetries: config.maxRetries,
      });
      await sleep(retryAfterMs);
      continue;
    }

    // Transient server errors — retry with backoff
    if (response.status >= 500 && response.status < 600) {
      if (attempt < config.maxRetries) {
        const backoffMs = Math.min(1000 * 2 ** (attempt - 1), 16_000);
        logger.warn("llm", `server error ${response.status}, retrying in ${backoffMs}ms`, {
          attempt,
        });
        await sleep(backoffMs);
        continue;
      }
      throw new LLMError(
        `LLM API returned server error ${response.status} after ${attempt} attempt(s). ` +
          `The LLM provider may be experiencing issues.`,
        response.status
      );
    }

    let body: string;
    try {
      body = await response.text();
    } catch {
      body = "<unreadable>";
    }

    if (!response.ok) {
      let hint = "";
      if (response.status === 401) hint = " Check LLM_API_KEY.";
      if (response.status === 404) hint = " Check LLM_BASE_URL and LLM_MODEL.";
      if (response.status === 400) hint = " The model may not support this request format.";
      throw new LLMError(
        `LLM API returned HTTP ${response.status}.${hint}\n  Body: ${body.slice(0, 300)}`,
        response.status,
        body
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new LLMError(
        `LLM API returned non-JSON response. Is LLM_BASE_URL correct?\n  Body: ${body.slice(0, 200)}`
      );
    }

    const p = parsed as Record<string, unknown>;
    const choices = p["choices"] as Array<Record<string, unknown>> | undefined;
    const content = (
      (choices?.[0]?.["message"] as Record<string, unknown> | undefined)?.["content"]
    ) as string | undefined;

    if (typeof content !== "string" || content.length === 0) {
      throw new LLMError(
        `LLM response missing content field. The model may have refused to respond.\n` +
          `  Raw response: ${body.slice(0, 300)}`
      );
    }

    logger.response(content);

    const usage = p["usage"] as Record<string, unknown> | undefined;
    const tokensUsed =
      typeof usage?.["total_tokens"] === "number" ? usage["total_tokens"] : undefined;

    return {
      content,
      ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    };
  }
}

/**
 * Human-readable hints when fetch() to the LLM API fails (connection refused, DNS, etc.).
 */
export function formatLlmNetworkFailureMessage(
  baseUrl: string,
  attempts: number,
  errMsg: string
): string {
  let out = `Network error calling LLM after ${attempts} attempt(s): ${errMsg}`;
  const lower = baseUrl.toLowerCase();
  if (lower.includes("127.0.0.1") || lower.includes("localhost")) {
    out +=
      "\n\nLocal OpenAI-compatible API (e.g. Ollama):" +
      "\n  • The API must be running on the same machine as this CLI process." +
      "\n  • CI runners, cloud agents, and remote SSH sessions cannot reach your laptop's localhost." +
      "\n  • Typical URL: LLM_BASE_URL=http://127.0.0.1:11434/v1 with Ollama running." +
      "\n  • Quick check: n8n-to-agent check-llm";
  } else {
    out +=
      "\n\nCheck LLM_BASE_URL, TLS/proxy, firewall, and VPN. " +
      "Run n8n-to-agent check-llm after setting LLM_* env vars.";
  }
  return out;
}

const PROBE_TIMEOUT_MS = 20_000;

/**
 * Single lightweight request to verify the OpenAI-compatible endpoint is reachable.
 * Use before long transpiles or in CI scripts (same env vars as convert).
 */
export async function probeLlmConnection(
  config: LLMConfig
): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  if (config.provider !== undefined && config.provider !== "openai") {
    try {
      const r = await callOAuthCli(config, [{ role: "user", content: "Reply with exactly: OK" }]);
      return { ok: true, message: `LLM OK — ${config.provider} CLI (OAuth login), replied: ${r.content.trim().slice(0, 40)}` };
    } catch (err: unknown) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
  const url = `${config.baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: "user", content: "ok" }],
        max_tokens: 1,
        temperature: 0,
      }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!response.ok) {
      const body = await response.text();
      const snippet = body.length > 200 ? `${body.slice(0, 200)}…` : body;
      return {
        ok: false,
        message: `HTTP ${response.status}: ${snippet}`,
      };
    }
    return {
      ok: true,
      message: `LLM endpoint OK — ${config.baseUrl} (model: ${config.model})`,
    };
  } catch (err: unknown) {
    clearTimeout(timeoutId);
    const msg = err instanceof Error ? err.message : String(err);
    const isAbort = err instanceof Error && err.name === "AbortError";
    const core = isAbort ? `probe timed out after ${PROBE_TIMEOUT_MS}ms` : msg;
    return {
      ok: false,
      message: formatLlmNetworkFailureMessage(config.baseUrl, 1, core),
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Flatten chat messages into one prompt for a one-shot agent CLI. */
export function flattenMessages(messages: LLMMessage[]): string {
  return messages.map((m) => `### ${m.role.toUpperCase()}\n${m.content}`).join("\n\n");
}

/** Read model.default / model.provider from the Hermes config (top-level `model:` block). */
export function hermesDefaults(home = process.env["HERMES_HOME"] ?? join(homedir(), ".hermes")): { model: string; provider: string } {
  try {
    const block = /^model:\s*\n((?:[ \t]+.*\n?)*)/m.exec(readFileSync(join(home, "config.yaml"), "utf-8"))?.[1] ?? "";
    const get = (k: string) => new RegExp(`^\\s+${k}:\\s*["']?([^"'\\s#]+)`, "m").exec(block)?.[1] ?? "";
    return { model: get("default"), provider: get("provider") };
  } catch {
    return { model: "", provider: "" };
  }
}

/**
 * argv for each OAuth CLI. The prompt always goes on stdin (no argv size limit).
 * Both run with NO tools: the prompt contains untrusted workflow JSON, so an
 * agent with terminal/file/MCP tools could be prompt-injected into running commands.
 *   hermes: --safe-mode (no MCP, plugins, memory, user config) + -t todo (no side effects);
 *           safe-mode ignores config.yaml, so provider/model are passed explicitly.
 *   claude: --tools "" (no tools at all).
 */
export function oauthCommand(provider: LLMProvider, model: string): [string, string[]] {
  if (provider === "hermes") {
    const d = hermesDefaults();
    const hp = process.env["LLM_HERMES_PROVIDER"] ?? d.provider;
    const hm = model || d.model;
    if (!hp || !hm) {
      throw new LLMError(
        "Could not read model.provider / model.default from ~/.hermes/config.yaml. " +
          "Set LLM_HERMES_PROVIDER and LLM_MODEL (e.g. anthropic / claude-sonnet-4-5)."
      );
    }
    return ["hermes", ["--safe-mode", "chat", "--provider", hp, "-m", hm, "-t", "todo",
      "--query-file", "/dev/stdin", "--oneshot", "-Q"]];
  }
  return ["claude", ["-p", "--output-format", "text", "--tools", "", ...(model ? ["--model", model] : [])]];
}

function callOAuthCli(config: LLMConfig, messages: LLMMessage[]): Promise<LLMResponse> {
  let cmd: string, args: string[];
  try {
    [cmd, args] = oauthCommand(config.provider!, config.model);
  } catch (e) {
    return Promise.reject(e);
  }
  logger.debug("llm", "callOAuthCli", { cmd, model: config.model || "(cli default)" });
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), config.timeoutMs);
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new LLMError(`Cannot run "${cmd}" (${e.message}). Install it and log in once (OAuth), or use LLM_PROVIDER=openai.`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // hermes -Q wraps the answer in "Session: …" / "session_id: …" lines
      const content = out.replace(/^Session: \S+\s*\n/, "").replace(/\n+session_id: \S+\s*$/, "").trim();
      if (code !== 0 || content.length === 0) {
        reject(new LLMError(`${cmd} exited ${code}${content ? "" : " with empty output"}. Is it logged in? ${err.slice(0, 300)}`));
        return;
      }
      logger.response(content);
      resolve({ content });
    });
    child.stdin.end(flattenMessages(messages));
  });
}
