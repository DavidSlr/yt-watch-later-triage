// One call per (model, case). Every provider returns the same record:
//   { raw, usage: { inputTokens, outputTokens, reasoningTokens }, providerCostUsd, servedBy, meta }
// Gemini and Anthropic go through the SHIPPED WLA_AI.callGemini / callClaude
// (same request body as the extension); a recording fetch reads usage fields.
// OpenRouter and the claude CLI are not in the extension, so they mirror the
// Claude path's parameters (system prompt + one user message, max_tokens WLA_AI.MAX_OUTPUT_TOKENS,
// temperature 0.3 where the arm allows it).

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WLA_AI, WLA_PROMPTS, withFetchRecorder, ROOT } from "./shipped.js";

export class TransportError extends Error {
  constructor(message, retryable = true) { super(message); this.retryable = retryable; }
}

export function loadEnv() {
  const file = path.join(ROOT, "eval", ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

function need(name) {
  const v = process.env[name];
  if (!v) throw new TransportError(`${name} is not set (put it in eval/.env)`, false);
  return v;
}

function httpError(e) {
  const m = String(e?.message ?? e);
  const status = Number(m.match(/HTTP (\d{3})/)?.[1]);
  // 429 / 5xx / network errors are worth retrying; other 4xx are not.
  return new TransportError(m, !status || status === 429 || status >= 500);
}

async function callGemini(model, prompt) {
  const key = need("GEMINI_API_KEY");
  const { value, error, calls } = await withFetchRecorder(() => WLA_AI.callGemini(key, model, prompt));
  const json = calls.at(-1)?.json;
  if (error) {
    // "returned no text" (e.g. MAX_TOKENS/SAFETY) is a model failure, not transport.
    if (/returned no text/.test(error.message)) return { raw: "", failure: error.message, usage: geminiUsage(json), meta: { finishReason: json?.candidates?.[0]?.finishReason } };
    throw httpError(error);
  }
  return { raw: value, usage: geminiUsage(json), servedBy: "google-ai-studio", meta: { modelVersion: json?.modelVersion, finishReason: json?.candidates?.[0]?.finishReason } };
}

function geminiUsage(json) {
  const u = json?.usageMetadata ?? {};
  // Thinking tokens are billed as output tokens.
  return { inputTokens: u.promptTokenCount ?? null, outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0), reasoningTokens: u.thoughtsTokenCount ?? 0 };
}

async function callAnthropic(model, prompt) {
  const key = need("ANTHROPIC_API_KEY");
  const { value, error, calls } = await withFetchRecorder(() => WLA_AI.callClaude(key, model, prompt));
  const json = calls.at(-1)?.json;
  if (error) {
    if (/returned no text/.test(error.message)) return { raw: "", failure: error.message, usage: anthropicUsage(json) };
    throw httpError(error);
  }
  return { raw: value, usage: anthropicUsage(json), servedBy: "anthropic", meta: { stopReason: json?.stop_reason, model: json?.model } };
}

function anthropicUsage(json) {
  const u = json?.usage ?? {};
  return { inputTokens: u.input_tokens ?? null, outputTokens: u.output_tokens ?? null, reasoningTokens: 0 };
}

// cfg.system replaces the extension's system prompt (judge only).
export async function callOpenRouter(model, prompt, cfg) {
  const key = need("OPENROUTER_API_KEY");
  const body = {
    model,
    messages: [{ role: "system", content: cfg.system ?? WLA_PROMPTS.system }, { role: "user", content: prompt }],
    max_tokens: WLA_AI.MAX_OUTPUT_TOKENS,
    usage: { include: true },
  };
  // Like the shipped Gemini call; cfg.temperature null omits it (models that reject it).
  if (cfg.temperature !== null) body.temperature = cfg.temperature ?? 0.3;
  // Pin the upstream provider so routing doesn't add variance.
  if (cfg.openrouterProvider) body.provider = { order: [cfg.openrouterProvider], allow_fallbacks: false };
  if (cfg.reasoning) body.reasoning = cfg.reasoning;
  let resp;
  try {
    resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, "X-Title": "wla-eval" },
      body: JSON.stringify(body),
    });
  } catch (e) { throw new TransportError(e.message); }
  const text = await resp.text();
  if (!resp.ok) throw httpError(new Error(`OpenRouter HTTP ${resp.status}: ${WLA_AI.extractApiError(text)}`));
  const json = JSON.parse(text);
  if (json.error) throw new TransportError(`OpenRouter error: ${json.error.message ?? JSON.stringify(json.error)}`);
  const choice = json.choices?.[0];
  const u = json.usage ?? {};
  return {
    raw: choice?.message?.content ?? "",
    failure: choice?.message?.content ? null : `no text (finish_reason: ${choice?.finish_reason})`,
    usage: { inputTokens: u.prompt_tokens ?? null, outputTokens: u.completion_tokens ?? null, reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0 },
    providerCostUsd: typeof u.cost === "number" ? u.cost : null,
    servedBy: json.provider ?? null,
    meta: { finishReason: choice?.finish_reason, model: json.model, id: json.id },
  };
}

// claude -p from an empty scratch dir with an empty config dir, so no CLAUDE.md,
// memory, settings, hooks, plugins or MCP servers reach the model. Auth comes
// from CLAUDE_CODE_OAUTH_TOKEN (`claude setup-token`). No temperature or
// max_tokens control, and Claude Code adds its own overhead: quality only.
const CLI_HOME = path.join(ROOT, "eval", "data", "claude-cli");
function claudeBinary() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  if (process.platform === "win32") {
    // npm's claude.cmd shim needs a shell; call the native binary behind it.
    const exe = path.join(process.env.APPDATA ?? "", "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    if (fs.existsSync(exe)) return exe;
  }
  return "claude";
}
// opts.system replaces the extension's system prompt (the judge uses its own);
// opts.thinking keeps the CLI's default thinking on (judge only).
export async function callClaudeCli(model, prompt, opts = {}) {
  const token = need("CLAUDE_CODE_OAUTH_TOKEN");
  const cwd = path.join(CLI_HOME, "cwd");
  const configDir = path.join(CLI_HOME, "config");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|AI_AGENT)/.test(k)));
  // MAX_THINKING_TOKENS=0: the CLI turns thinking on by default (seen: 100-200
  // thinking tokens on a tiny prompt); the extension sends no thinking.
  Object.assign(env, { CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CONFIG_DIR: configDir });
  if (!opts.thinking) env.MAX_THINKING_TOKENS = "0";
  const args = [
    "-p", "--model", model,
    "--system-prompt", opts.system ?? WLA_PROMPTS.system,
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--no-session-persistence",
    "--output-format", "json",
  ];
  const out = await new Promise((resolve, reject) => {
    // No shell: on Windows a shell concatenates arguments unescaped, which
    // mangles the multi-line system prompt and the empty --tools value.
    const child = spawn(claudeBinary(), args, { cwd, env, windowsHide: true });
    let stdout = "", stderr = "";
    const timeoutMs = opts.timeoutMs ?? 240000;
    const timer = setTimeout(() => { child.kill(); reject(new TransportError(`claude CLI timed out after ${timeoutMs / 1000} s`)); }, timeoutMs);
    child.on("close", () => clearTimeout(timer));
    child.stdout.on("data", d => stdout += d);
    child.stderr.on("data", d => stderr += d);
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
    child.stdin.end(prompt);
  });
  let json;
  try { json = JSON.parse(out.stdout); } catch { throw new TransportError(`claude CLI exit ${out.code}: ${(out.stderr || out.stdout).slice(0, 300)}`); }
  if (json.is_error) throw new TransportError(`claude CLI: ${String(json.result).slice(0, 300)}`, !/authenticate|login/i.test(json.result));
  const u = json.usage ?? {};
  return {
    raw: json.result ?? "",
    usage: {
      inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      outputTokens: u.output_tokens ?? null,
      reasoningTokens: u.output_tokens_details?.thinking_tokens ?? 0,
    },
    providerCostUsd: null, // subscription run: never used for cost
    servedBy: "claude-cli",
    meta: { cliReportedCostUsd: json.total_cost_usd, durationApiMs: json.duration_api_ms, numTurns: json.num_turns, models: Object.keys(json.modelUsage ?? {}), stopReason: json.stop_reason },
  };
}

export async function callModel(cfg, prompt) {
  switch (cfg.provider) {
    case "gemini": return callGemini(cfg.model, prompt);
    case "anthropic": return callAnthropic(cfg.model, prompt);
    case "openrouter": return callOpenRouter(cfg.model, prompt, cfg);
    case "claude-cli": return callClaudeCli(cfg.model, prompt);
    default: throw new TransportError(`unknown provider ${cfg.provider}`, false);
  }
}
