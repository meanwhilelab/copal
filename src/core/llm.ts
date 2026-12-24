import { config } from "../config.js";

export type LlmInput = { system: string; user: string; json?: boolean };
export type LlmOutput = { text: string; inputTokens: number; outputTokens: number; model: string };

export interface LlmProvider {
  readonly model: string;
  complete(input: LlmInput): Promise<LlmOutput>;
}

/** Gemini via @google/genai (verified v2.10 API). */
export function geminiProvider(model: string, apiKey: string): LlmProvider {
  return {
    model,
    async complete({ system, user, json }) {
      const { GoogleGenAI } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey });
      const response = await ai.models.generateContent({
        model,
        contents: user,
        config: {
          systemInstruction: system,
          temperature: 0.2,
          ...(json ? { responseMimeType: "application/json" } : {}),
        },
      });
      const usage = response.usageMetadata;
      return {
        text: response.text ?? "",
        inputTokens: usage?.promptTokenCount ?? 0,
        outputTokens: usage?.candidatesTokenCount ?? 0,
        model,
      };
    },
  };
}

/**
 * Anthropic via @anthropic-ai/sdk. Claude Haiku 5.5 thinks by default and that
 * thinking shares `max_tokens` with the answer, so the ceiling is generous (a cap,
 * not a reservation). It also rejects non-default sampling parameters, so none are
 * sent. A cut-off answer or a refusal (both HTTP 200) throws, so the chain fails
 * over instead of storing a partial synthesis.
 */
export function anthropicProvider(model: string, apiKey: string, fetchImpl: typeof fetch = fetch): LlmProvider {
  return {
    model,
    async complete({ system, user }) {
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      const client = new Anthropic({ apiKey, fetch: fetchImpl });
      const response = await client.messages.create({
        model,
        max_tokens: 8000,
        system,
        messages: [{ role: "user", content: user }],
      });
      if (response.stop_reason === "refusal") throw new Error(`anthropic ${model}: request declined`);
      if (response.stop_reason === "max_tokens") {
        throw new Error(`anthropic ${model}: answer truncated (raise max_tokens)`);
      }
      const text = response.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      return {
        text,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        model,
      };
    },
  };
}

/**
 * OpenAI chat completions over raw fetch (same idiom as the embeddings client —
 * no SDK dependency). The GPT-5.x family differs from the older chat API in two
 * ways this must respect, both verified against the live API:
 *   - `max_tokens` is rejected; the parameter is `max_completion_tokens`.
 *   - `temperature` accepts only its default (1), so it is not sent at all.
 * Reasoning tokens are billed inside `completion_tokens` and consume the
 * completion budget, so the ceiling is generous — it is a cap, not a
 * reservation, and truncation before any visible text is treated as a failure
 * so the chain fails over instead of writing an empty synthesis.
 */
export function openaiProvider(
  model: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): LlmProvider {
  return {
    model,
    async complete({ system, user, json }) {
      const res = await fetchImpl("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          max_completion_tokens: 8000,
          ...(json ? { response_format: { type: "json_object" } } : {}),
        }),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`openai ${res.status}: ${detail.slice(0, 200)}`);
      }
      const body = (await res.json()) as {
        choices?: { message?: { content?: string | null }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const choice = body.choices?.[0];
      const text = choice?.message?.content ?? "";
      if (!text.trim() && choice?.finish_reason === "length") {
        // Reasoning consumed the whole budget — louder than a silent empty answer.
        throw new Error(`openai ${model}: completion truncated before any output (raise max_completion_tokens)`);
      }
      return {
        text,
        inputTokens: body.usage?.prompt_tokens ?? 0,
        outputTokens: body.usage?.completion_tokens ?? 0,
        model,
      };
    },
  };
}

// Provider registry: add a factory + its API-key env var here to make a provider
// selectable anywhere in the model chain. Copal is provider-agnostic — the
// chain is an ordered list of `provider:model`, tried in priority order.
const PROVIDERS: Record<string, (model: string, apiKey: string) => LlmProvider> = {
  gemini: geminiProvider,
  anthropic: anthropicProvider,
  openai: openaiProvider,
};
const API_KEY_ENV: Record<string, string> = {
  gemini: "GEMINI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};

/** The configured model chain as concrete providers, in priority order. Skips
 *  entries with an unknown provider or a missing API key (logged, not fatal). */
export function providersFromEnv(): LlmProvider[] {
  const out: LlmProvider[] = [];
  for (const { provider, model } of config.capture.housekeeper.models) {
    const make = PROVIDERS[provider];
    if (!make) {
      console.warn(`housekeeper: unknown provider "${provider}" in model chain — skipping ${provider}:${model}`);
      continue;
    }
    const key = process.env[API_KEY_ENV[provider] ?? ""];
    if (!key) {
      console.warn(`housekeeper: no API key (${API_KEY_ENV[provider] ?? "?"}) for "${provider}" — skipping ${provider}:${model}`);
      continue;
    }
    out.push(make(model, key));
  }
  return out;
}

/**
 * Wrap an ordered provider list into one that fails over: try each in turn,
 * logging a warning when it falls through, and throw only if every provider
 * fails. The returned `LlmOutput.model` reflects whichever provider actually
 * answered, so cost metering stays correct across failover.
 */
export function chainProvider(providers: LlmProvider[]): LlmProvider {
  if (providers.length === 0) throw new Error("chainProvider: empty provider list");
  return {
    model: providers[0]!.model,
    async complete(input) {
      const errors: string[] = [];
      for (let i = 0; i < providers.length; i++) {
        try {
          const out = await providers[i]!.complete(input);
          if (i > 0) console.warn(`housekeeper: model chain fell over to "${providers[i]!.model}" (position ${i + 1})`);
          return { ...out, model: out.model || providers[i]!.model };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${providers[i]!.model}: ${msg}`);
          console.warn(`housekeeper: model "${providers[i]!.model}" failed (${msg}); trying next in chain`);
        }
      }
      throw new Error(`all ${providers.length} model(s) in the chain failed — ${errors.join(" | ")}`);
    },
  };
}

/** The configured LLM provider: the whole model chain wrapped for automatic
 *  failover, or null if no usable provider is configured. */
export function providerFromEnv(): LlmProvider | null {
  const providers = providersFromEnv();
  return providers.length ? chainProvider(providers) : null;
}

/** Cheap, side-effect-free check for whether ANY chain entry is usable (known
 *  provider + present API key). Used by /status to tell "AI deliberately not
 *  configured" (advisory) apart from "worker configured but stopped" (degraded)
 *  — without the warning logs providersFromEnv() emits. */
export function hasConfiguredProvider(): boolean {
  return config.capture.housekeeper.models.some(({ provider }) => {
    const envVar = API_KEY_ENV[provider];
    return !!envVar && !!process.env[envVar] && !!PROVIDERS[provider];
  });
}

let warnedUnpriced = false;

export function costMicros(model: string, inputTokens: number, outputTokens: number): number {
  const prices = config.capture.housekeeper.prices;
  let price = prices[model];
  if (!price) {
    // Unknown model must NOT silently disable the daily spend cap. Charge at the
    // most expensive known rate so the cap still trips, and warn (once).
    if (!warnedUnpriced) {
      console.warn(
        `housekeeper: no price for model "${model}" — billing at the most expensive known rate so the spend cap still applies. Add it to config.capture.housekeeper.prices.`,
      );
      warnedUnpriced = true;
    }
    const all = Object.values(prices);
    price = all.reduce(
      (max, p) => ({ inPerM: Math.max(max.inPerM, p.inPerM), outPerM: Math.max(max.outPerM, p.outPerM) }),
      { inPerM: 0, outPerM: 0 },
    );
  }
  // $/M tokens → micro-dollars (≈ micro-euros at this precision; cap is coarse).
  return Math.round(inputTokens * price.inPerM + outputTokens * price.outPerM);
}
