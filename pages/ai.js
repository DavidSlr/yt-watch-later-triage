// ============================================================================
// AI provider adapter — Gemini, Claude, and Mistral models through OpenRouter.
// The user brings their own API key.
// Settings live in browser.storage.local under "aiSettings".
// ============================================================================

const WLA_AI = {
  // Output token limit (Claude, OpenRouter). Thinking counts toward it, and newer
  // models think by default. At 8,000 a 60-item list was cut off on every try, at
  // 16,000 on 1 of 6. Only tokens actually generated are billed.
  MAX_OUTPUT_TOKENS: 24000,

  // `model` is used when the settings field is empty. `models` are the suggestions
  // offered there (all measured in eval/); any other model ID can be typed.
  PROVIDERS: {
    gemini: {
      label: "Google Gemini",
      model: "gemini-2.5-flash",
      models: ["gemini-2.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
      call: "callGemini",
    },
    claude: {
      label: "Anthropic Claude",
      model: "claude-haiku-5-5",
      models: ["claude-haiku-5-5", "claude-sonnet-5-5"],
      call: "callClaude",
    },
    openrouter: {
      label: "Mistral via OpenRouter",
      model: "mistral-5-flash",
      models: ["mistral-5-flash"],
      call: "callOpenRouter",
    },
  },

  // Returns flat { provider, apiKey, model, outputLanguage } for the active provider.
  // outputLanguage: language code to always write in, "" = same as the video.
  // Handles both the new per-provider format and the legacy flat format.
  async getSettings() {
    const { aiSettings } = await browser.storage.local.get("aiSettings");
    const provider = aiSettings?.provider ?? "gemini";
    let apiKey, model;
    if (aiSettings && typeof aiSettings[provider] === "object") {
      // New per-provider format: { provider, gemini: {apiKey, model}, claude: {apiKey, model} }
      const ps = aiSettings[provider] ?? {};
      apiKey = ps.apiKey ?? "";
      model  = ps.model  ?? "";
    } else {
      // Legacy flat format: { provider, apiKey, model }
      apiKey = aiSettings?.apiKey ?? "";
      model  = aiSettings?.model  ?? "";
    }
    return { provider, apiKey, model, outputLanguage: aiSettings?.outputLanguage ?? "" };
  },

  // Returns all per-provider settings for the modal.
  // Migrates legacy flat format automatically.
  async getAllProviderSettings() {
    const { aiSettings } = await browser.storage.local.get("aiSettings");
    const result = { provider: aiSettings?.provider ?? "gemini" };
    for (const id of Object.keys(this.PROVIDERS)) {
      result[id] = { apiKey: aiSettings?.[id]?.apiKey ?? "", model: aiSettings?.[id]?.model ?? "" };
    }
    // Legacy flat format: put the saved key under its provider
    if (aiSettings?.apiKey && typeof aiSettings.gemini !== "object") {
      result[result.provider] = { apiKey: aiSettings.apiKey, model: aiSettings.model ?? "" };
    }
    return result;
  },

  async saveAllProviderSettings(all) {
    await browser.storage.local.set({ aiSettings: all });
  },

  async isConfigured() {
    const s = await this.getSettings();
    return !!s.apiKey;
  },

  // --------------------------------------------------------------------------
  // Main entry: analyze a video. Returns the parsed JSON analysis object.
  // --------------------------------------------------------------------------
  // opts.maxTranscriptChars is passed to buildPrompt (null = full transcript).
  async analyze(video, comments, transcript = null, transcriptLang = null, opts = {}) {
    const settings = await this.getSettings();
    if (!settings.apiKey) throw new Error("NO_API_KEY");

    const prompt = WLA_PROMPTS.buildPrompt(video, comments, transcript, transcriptLang,
      { outputLanguage: settings.outputLanguage, ...opts });

    return this.parseAnalysis(await this.callProvider(settings, prompt));
  },

  callProvider(settings, prompt) {
    const provider = this.PROVIDERS[settings.provider];
    if (!provider) throw new Error(`Unknown AI provider: ${settings.provider}`);
    return this[provider.call](settings.apiKey, settings.model || provider.model, prompt);
  },

  // Minimal request to verify a key/model works (used by the Test button)
  async test() {
    const settings = await this.getSettings();
    if (!settings.apiKey) throw new Error("NO_API_KEY");
    const prompt = 'Reply with exactly this JSON: {"ok": true}';
    const raw = await this.callProvider(settings, prompt);
    return raw.includes("true");
  },

  // --------------------------------------------------------------------------
  // Providers
  // --------------------------------------------------------------------------
  async callGemini(apiKey, model, prompt) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: WLA_PROMPTS.system }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.3,
        },
      }),
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      throw new Error(`Gemini API HTTP ${resp.status}: ${this.extractApiError(body)}`);
    }

    const json = await resp.json();
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error(`Gemini returned no text (finishReason: ${json?.candidates?.[0]?.finishReason ?? "unknown"})`);
    return text;
  },

  async callClaude(apiKey, model, prompt) {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model,
        max_tokens: this.MAX_OUTPUT_TOKENS,
        system: WLA_PROMPTS.system,
        messages: [{ role: "user", content: prompt }],
        ...this.claudeEffort(model),
      }),
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      throw new Error(`Claude API HTTP ${resp.status}: ${this.extractApiError(body)}`);
    }

    const json = await resp.json();
    const text = json?.content?.find(b => b.type === "text")?.text;
    if (!text) throw new Error(`Claude returned no text (stop_reason: ${json?.stop_reason ?? "unknown"})`);
    return text;
  },

  // Low effort for Haiku 5.5 and later: in the eval it was as good as the default,
  // twice as fast and cheaper. Haiku 4.5 and older reject the setting. Bigger models
  // keep their own default, which is what was measured.
  claudeEffort(model) {
    return /^claude-haiku-(?![34]\b)\d/.test(model) ? { output_config: { effort: "low" } } : {};
  },

  // Mistral models only, and only on Mistral's own servers: no fallback to other
  // hosts, and zero data retention (skips Mistral's cheaper "contributor" variant).
  // Same request as in the eval: minimal thinking, no temperature (Mistral 5 Flash rejects it).
  async callOpenRouter(apiKey, model, prompt) {
    const id = model.includes("/") ? model : `mistralai/${model}`;
    if (!id.startsWith("mistralai/")) throw new Error(`Only Mistral models are supported here, not "${model}"`);

    const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: id,
        messages: [{ role: "system", content: WLA_PROMPTS.system }, { role: "user", content: prompt }],
        max_tokens: this.MAX_OUTPUT_TOKENS,
        reasoning: { effort: "minimal" },
        provider: { only: ["mistral"], allow_fallbacks: false, zdr: true },
      }),
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      throw new Error(`OpenRouter API HTTP ${resp.status}: ${this.extractApiError(body)}`);
    }

    // OpenRouter can report an upstream error with status 200.
    const json = await resp.json();
    const error = json?.error ?? json?.choices?.[0]?.error;
    if (error) throw new Error(`OpenRouter error: ${error.message ?? JSON.stringify(error)}`);
    const text = json?.choices?.[0]?.message?.content;
    if (!text) throw new Error(`OpenRouter returned no text (finish_reason: ${json?.choices?.[0]?.finish_reason ?? "unknown"})`);
    return text;
  },

  // --------------------------------------------------------------------------
  // Response handling
  // --------------------------------------------------------------------------
  parseAnalysis(raw) {
    // Strip markdown fences if the model added them despite instructions
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    let data;
    try {
      data = JSON.parse(cleaned);
    } catch (e) {
      throw new Error(`AI response was not valid JSON: ${cleaned.slice(0, 200)}`);
    }
    if (typeof data.summary !== "string") {
      throw new Error("AI response missing 'summary' field");
    }
    return {
      summary: data.summary,
      clickbait: data.clickbait ? String(data.clickbait) : null,
      takeaways: Array.isArray(data.takeaways)
        ? data.takeaways
            .filter(t => t && t.point)
            .map(t => ({
              label: ["visual", "in depth"].includes(t.label) ? t.label : "simple",
              why: this.takeawayReason(t),
              point: String(t.point),
              ts: this.parseTimestamp(t.ts),
            }))
        : null,
      tags: {
        context: this.toTagList(data.tags?.context),
        type: this.toTagList(data.tags?.type),
      },
      sentiment: data.sentiment && typeof data.sentiment === "object"
        ? {
            positive: Number(data.sentiment.positive) || 0,
            neutral: Number(data.sentiment.neutral) || 0,
            critical: Number(data.sentiment.critical) || 0,
            themes: Array.isArray(data.sentiment.themes)
              ? data.sentiment.themes
                  .filter(t => t && t.theme)
                  .map(t => ({
                    tone: String(t.tone ?? "").toLowerCase() === "positive" ? "positive" : "negative",
                    theme: String(t.theme),
                    quote: t.quote ? String(t.quote) : null,
                  }))
              : [],
          }
        : null,
    };
  },

  // Tags are asked for as lists, but "pick exactly one" makes some models write
  // a plain string ("quick watch"): accept both.
  toTagList(v) {
    if (typeof v === "string") return v.trim() ? [v.trim()] : [];
    return Array.isArray(v) ? v.filter(x => typeof x === "string" && x.trim()).map(x => x.trim()) : [];
  },

  // A few words on why a point is worth watching. Dropped when the point is "simple" or when the
  // model writes a sentence instead of a reason.
  takeawayReason(t) {
    const why = typeof t.why === "string" ? t.why.trim().replace(/\.$/, "") : "";
    if (!why || !["visual", "in depth"].includes(t.label)) return null;
    return why.split(/\s+/).length <= 12 ? why : null;
  },

  // Takeaway "ts" → seconds. The prompt asks for the transcript marker as
  // written ("12:34", "75:02"; "1:15:02" also accepted) so the model never does
  // the arithmetic itself. A plain number is taken as seconds (older prompt).
  parseTimestamp(ts) {
    if (typeof ts === "number") return Number.isFinite(ts) && ts >= 0 ? Math.round(ts) : null;
    if (typeof ts !== "string") return null;
    const m = ts.trim().match(/^\[?(?:(\d+):)?(\d+):(\d{2})\]?$/);
    if (!m) return null;
    return (Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3]);
  },

  extractApiError(body) {
    try {
      const j = JSON.parse(body);
      const message = j?.error?.message ?? j?.message ?? body.slice(0, 300);
      // OpenRouter puts the upstream's own reason (e.g. a rate limit) in metadata.raw
      const raw = j?.error?.metadata?.raw;
      return typeof raw === "string" && raw ? `${message} (${raw.slice(0, 200)})` : message;
    } catch {
      return body.slice(0, 300);
    }
  },
};
