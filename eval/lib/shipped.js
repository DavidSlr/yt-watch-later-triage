// Loads the extension's SHIPPED browser scripts into Node, unchanged, so the
// eval runs exactly the prompt, parser and comment extraction the extension
// uses. The files are browser globals (not modules), so each one is evaluated
// in a vm context with minimal stubs and its top-level `const` is exported.
//
// If any of these files change, the eval picks the change up automatically.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// The shipped provider calls use the global fetch. The eval swaps in a
// recording fetch (see withFetchRecorder) to read usage fields the extension
// itself ignores, without changing the request the shipped code builds.
// Async-local so concurrent runs each record only their own calls.
const recorder = new AsyncLocalStorage();
async function hookedFetch(url, init) {
  const resp = await fetch(url, init);
  const calls = recorder.getStore();
  if (calls) {
    const body = await resp.clone().text();
    let json = null;
    try { json = JSON.parse(body); } catch {}
    calls.push({ url: String(url).replace(/key=[^&]+/, "key=REDACTED"), status: resp.status, json });
  }
  return resp;
}

export async function withFetchRecorder(fn) {
  const calls = [];
  try {
    return { value: await recorder.run(calls, fn), calls };
  } catch (error) {
    return { error, calls };
  }
}

function loadBrowserScript(relPath, exportNames, extraGlobals = {}) {
  const file = path.join(ROOT, relPath);
  const src = fs.readFileSync(file, "utf8");
  const ctx = vm.createContext({
    console, fetch: hookedFetch, URL, TextEncoder, setTimeout, clearTimeout,
    browser: {
      runtime: { onMessage: { addListener() {} } },
      storage: { local: { async get() { return {}; }, async set() {} } },
    },
    ...extraGlobals,
  });
  // `const` declarations are not context properties: export them explicitly.
  const exporter = exportNames.map(n => `globalThis.__exp_${n} = ${n};`).join("\n");
  vm.runInContext(`${src}\n;${exporter}`, ctx, { filename: file });
  const out = {};
  for (const n of exportNames) out[n] = ctx[`__exp_${n}`];
  return out;
}

// SHA-256 of a shipped file, recorded in every result so runs can be tied to
// the exact prompt/parser version.
export function fileHash(relPath) {
  return crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, relPath))).digest("hex").slice(0, 12);
}

const { WLA_PROMPTS } = loadBrowserScript("pages/prompts.js", ["WLA_PROMPTS"]);
const { WLA_AI } = loadBrowserScript("pages/ai.js", ["WLA_AI"], { WLA_PROMPTS });
const contentScript = loadBrowserScript("content.js",
  ["findCommentsContinuation", "extractCommentTexts", "buildContext"],
  { window: {}, document: { cookie: "" } });

export { WLA_PROMPTS, WLA_AI, ROOT };
export const { findCommentsContinuation, extractCommentTexts, buildContext } = contentScript;

export const PROMPT_VERSION = {
  prompts: fileHash("pages/prompts.js"),
  ai: fileHash("pages/ai.js"),
};
