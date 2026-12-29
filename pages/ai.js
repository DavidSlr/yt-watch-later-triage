// ============================================================================
// AI provider adapter — Gemini (free tier) and Claude (user API key).
// Settings live in browser.storage.local under "aiSettings".
// ============================================================================

const WLA_AI = {
  // Output token limit for providers that require one (Claude). Thinking counts
  // toward it, and newer models think by default: at 2,500 about half of
  // Claude Haiku 5.5's answers were cut off mid-JSON. Only tokens actually
  // generated are billed, so a high limit costs nothing extra.
  MAX_OUTPUT_TOKENS: 8000,


  DEFAULTS: {
    gemini: { model: "gemini-2.5-flash" },
    claude: { model: "claude-haiku-4-5" },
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
    const provider = aiSettings?.provider ?? "gemini";
    if (aiSettings && typeof aiSettings.gemini === "object") {
      return {
        provider,
        gemini: { apiKey: aiSettings.gemini?.apiKey ?? "", model: aiSettings.gemini?.model ?? "" },
        claude: { apiKey: aiSettings.claude?.apiKey ?? "", model: aiSettings.claude?.model ?? "" },
      };
    }
    // Migrate legacy format: put the saved key under its provider
    const result = {
      provider,
      gemini: { apiKey: "", model: "" },
      claude:  { apiKey: "", model: "" },
    };
    if (aiSettings?.apiKey) result[provider] = { apiKey: aiSettings.apiKey, model: aiSettings.model ?? "" };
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

    const model = settings.model || this.DEFAULTS[settings.provider]?.model;
    const prompt = WLA_PROMPTS.buildPrompt(video, comments, transcript, transcriptLang,
      { outputLanguage: settings.outputLanguage, ...opts });

    const raw = settings.provider === "claude"
      ? await this.callClaude(settings.apiKey, model, prompt)
      : await this.callGemini(settings.apiKey, model, prompt);

    return this.parseAnalysis(raw);
  },

  // Minimal request to verify a key/model works (used by the Test button)
  async test() {
    const settings = await this.getSettings();
    if (!settings.apiKey) throw new Error("NO_API_KEY");
    const model = settings.model || this.DEFAULTS[settings.provider]?.model;
    const prompt = 'Reply with exactly this JSON: {"ok": true}';
    const raw = settings.provider === "claude"
      ? await this.callClaude(settings.apiKey, model, prompt)
      : await this.callGemini(settings.apiKey, model, prompt);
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
              label: t.label === "worth watching" ? "worth watching" : "simple",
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
      return j?.error?.message ?? j?.message ?? body.slice(0, 300);
    } catch {
      return body.slice(0, 300);
    }
  },
};
