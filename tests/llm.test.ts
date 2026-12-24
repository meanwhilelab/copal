import { describe, expect, it } from "vitest";
import { anthropicProvider, chainProvider, costMicros, openaiProvider, type LlmProvider } from "../src/core/llm.js";

function fakeProvider(model: string, behavior: "ok" | "fail"): LlmProvider {
  return {
    model,
    async complete() {
      if (behavior === "fail") throw new Error(`${model} boom`);
      return { text: `from ${model}`, inputTokens: 1, outputTokens: 2, model };
    },
  };
}

describe("housekeeper model chain — failover", () => {
  it("uses the primary when it succeeds", async () => {
    const chain = chainProvider([fakeProvider("a", "ok"), fakeProvider("b", "ok")]);
    const out = await chain.complete({ system: "", user: "" });
    expect(out.text).toBe("from a");
    expect(out.model).toBe("a"); // metering must attribute the answering model
  });

  it("falls over to the next when the primary fails", async () => {
    const chain = chainProvider([fakeProvider("a", "fail"), fakeProvider("b", "ok")]);
    const out = await chain.complete({ system: "", user: "" });
    expect(out.text).toBe("from b");
    expect(out.model).toBe("b"); // cost is attributed to the fallback that answered
  });

  it("throws only when every provider in the chain fails", async () => {
    const chain = chainProvider([fakeProvider("a", "fail"), fakeProvider("b", "fail")]);
    await expect(chain.complete({ system: "", user: "" })).rejects.toThrow(/all 2 model/);
  });

  it("reports the primary as its declared model", () => {
    const chain = chainProvider([fakeProvider("a", "ok"), fakeProvider("b", "ok")]);
    expect(chain.model).toBe("a");
  });
});

describe("openaiProvider", () => {
  const reply = (over: Record<string, unknown> = {}, usage: Record<string, number> = {}) =>
    (async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "a synthesis" }, finish_reason: "stop", ...over }],
        usage: { prompt_tokens: 120, completion_tokens: 40, ...usage },
      }),
    })) as unknown as typeof fetch;

  const captureBody = () => {
    const seen: { body?: Record<string, unknown> } = {};
    const impl = (async (_url: unknown, init: RequestInit) => {
      seen.body = JSON.parse(String(init.body));
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      };
    }) as unknown as typeof fetch;
    return { seen, impl };
  };

  it("returns the text and maps usage to input/output tokens", async () => {
    const out = await openaiProvider("gpt-5.6-luna", "k", reply()).complete({ system: "s", user: "u" });
    expect(out).toEqual({ text: "a synthesis", inputTokens: 120, outputTokens: 40, model: "gpt-5.6-luna" });
  });

  it("sends max_completion_tokens and never temperature (GPT-5.x rejects both otherwise)", async () => {
    const { seen, impl } = captureBody();
    await openaiProvider("gpt-5.6-luna", "k", impl).complete({ system: "s", user: "u" });
    expect(seen.body!.max_completion_tokens).toBeGreaterThan(0);
    expect(seen.body!).not.toHaveProperty("max_tokens");
    expect(seen.body!).not.toHaveProperty("temperature");
  });

  it("asks for JSON only when the caller wants it", async () => {
    const a = captureBody();
    await openaiProvider("gpt-5.6-luna", "k", a.impl).complete({ system: "s", user: "u", json: true });
    expect(a.seen.body!.response_format).toEqual({ type: "json_object" });

    const b = captureBody();
    await openaiProvider("gpt-5.6-luna", "k", b.impl).complete({ system: "s", user: "u" });
    expect(b.seen.body!).not.toHaveProperty("response_format");
  });

  it("throws when reasoning ate the budget, so the chain fails over", async () => {
    const truncated = reply({ message: { content: "" }, finish_reason: "length" });
    await expect(
      openaiProvider("gpt-5.6-luna", "k", truncated).complete({ system: "s", user: "u" }),
    ).rejects.toThrow(/truncated/);
  });

  it("throws on a non-200", async () => {
    const bad = (async () => ({ ok: false, status: 429, text: async () => "rate limited" })) as unknown as typeof fetch;
    await expect(openaiProvider("gpt-5.6-luna", "k", bad).complete({ system: "s", user: "u" })).rejects.toThrow(/openai 429/);
  });

  it("is priced, so the daily cap meters it accurately", () => {
    // 1M in + 1M out at 0.20 / 1.20 $/M.
    expect(costMicros("gpt-5.6-luna", 1_000_000, 1_000_000)).toBe(Math.round((0.2 + 1.2) * 1_000_000));
  });
});

describe("anthropicProvider", () => {
  const MODEL = "claude-haiku-5-5";
  const serve = (over: Record<string, unknown> = {}) => {
    const seen: { body?: Record<string, unknown> } = {};
    const impl = (async (_url: unknown, init: RequestInit) => {
      seen.body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          id: "msg_1", type: "message", role: "assistant", model: MODEL,
          content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "a synthesis" }],
          stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 120, output_tokens: 40 },
          ...over,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    return { seen, impl };
  };
  const ask = (impl: typeof fetch) => anthropicProvider(MODEL, "k", impl).complete({ system: "s", user: "u" });

  it("returns only the text, ignoring thinking blocks, and maps usage", async () => {
    expect(await ask(serve().impl)).toEqual({ text: "a synthesis", inputTokens: 120, outputTokens: 40, model: MODEL });
  });

  it("leaves room for thinking, which shares the output budget with the answer", async () => {
    const { seen, impl } = serve();
    await ask(impl);
    expect(seen.body!.max_tokens).toBeGreaterThanOrEqual(8000);
  });

  it("throws on a truncated answer, so the chain fails over", async () => {
    await expect(ask(serve({ stop_reason: "max_tokens" }).impl)).rejects.toThrow(/truncated/);
  });

  it("throws on a refusal, which arrives as a 200, so the chain fails over", async () => {
    await expect(ask(serve({ stop_reason: "refusal" }).impl)).rejects.toThrow(/declined/);
  });

  it("is priced, so the daily cap meters it accurately", () => {
    expect(costMicros(MODEL, 1_000_000, 1_000_000)).toBe(600_000);
  });
});
