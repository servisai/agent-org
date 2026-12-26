/**
 * Gemini token prices (USD per 1M tokens, standard paid tier).
 * Source: https://ai.google.dev/gemini-api/docs/pricing, checked 2026-12-26.
 * Output prices include thinking tokens. Add a dated entry when Google announces a change.
 */
interface Rate {
  /** First day (UTC) this rate applies; omitted for the earliest known rate. */
  from?: string;
  input: number;
  output: number;
  /** Input tokens served from Gemini's prompt cache. */
  cached: number;
  /** Rate for the whole request when the prompt exceeds 200k tokens. */
  longPrompt?: { input: number; output: number; cached: number };
}

const FLASH_3_8: Rate[] = [
  { input: 0.75, output: 3.75, cached: 0.075 },
  { from: "2027-01-01", input: 1.5, output: 7.5, cached: 0.15 },
];

const GEMINI_RATES: Record<string, Rate[]> = {
  "gemini-4-carbon": [{ input: 4, output: 20, cached: 0.2 }],
  "gemini-4-neon": [{ input: 3, output: 15, cached: 0.15 }],
  "gemini-4-hydrogen": [{ input: 1.5, output: 7.5, cached: 0.075 }],
  "gemini-helium": [{ input: 1.5, output: 7.5, cached: 0.075 }],
  "gemini-3.8-flash": FLASH_3_8,
  "gemini-3.6-flash": FLASH_3_8,
  "gemini-3.5-flash-lite": [{ input: 0.3, output: 2.5, cached: 0.03 }],
  "gemini-3.1-pro-preview": [
    { input: 2, output: 12, cached: 0.2, longPrompt: { input: 4, output: 18, cached: 0.4 } },
  ],
  "gemini-3.1-flash-lite": [{ input: 0.25, output: 1.5, cached: 0.025 }],
  "gemini-3-flash-preview": [{ input: 0.5, output: 3, cached: 0.05 }],
  "gemini-2.5-flash-lite": [{ input: 0.1, output: 0.4, cached: 0.01 }],
};

/** A model missing from the table is charged at the highest known rate, so budgets fail safe. */
const UNKNOWN_MODEL_RATE: Rate = Object.values(GEMINI_RATES)
  .flat()
  .reduce((a, b) => (b.output > a.output ? b : a));

const LONG_PROMPT_TOKENS = 200_000;

/** The parts of Gemini's usageMetadata that are billed. */
export interface TokenUsage {
  /** Includes cachedContentTokenCount. */
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  toolUsePromptTokenCount?: number;
  /** Excludes thinking tokens. */
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
}

export function billedTokens(u: TokenUsage): { input: number; cached: number; output: number } {
  const prompt = u.promptTokenCount ?? 0;
  return {
    input: prompt + (u.toolUsePromptTokenCount ?? 0),
    cached: Math.min(u.cachedContentTokenCount ?? 0, prompt),
    output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
  };
}

const warned = new Set<string>();

function rateFor(model: string, at: Date): Rate {
  const rates = GEMINI_RATES[model.replace(/^models\//, "")];
  if (!rates) {
    if (!warned.has(model)) {
      warned.add(model);
      console.warn(
        `No price for model "${model}" in pricing.ts; charging the highest known rate until it is added.`
      );
    }
    return UNKNOWN_MODEL_RATE;
  }
  const day = at.toISOString().slice(0, 10);
  return rates.reduce((current, r) => (r.from && r.from <= day ? r : current), rates[0]);
}

export function estimateUsd(model: string, usage: TokenUsage, at: Date = new Date()): number {
  if (model.startsWith("ollama:")) return 0;
  const { input, cached, output } = billedTokens(usage);
  const rate = rateFor(model, at);
  const r = input > LONG_PROMPT_TOKENS && rate.longPrompt ? rate.longPrompt : rate;
  return ((input - cached) * r.input + cached * r.cached + output * r.output) / 1_000_000;
}
