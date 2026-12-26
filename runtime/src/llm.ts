import { GoogleGenAI } from "@google/genai";
import { ENV } from "./config.js";

/** Lazily constructed so importing this module never needs an API key (tests, scheduler). */
let client: GoogleGenAI | null = null;
export function getGenai(): GoogleGenAI {
  client ??= new GoogleGenAI({ apiKey: ENV.geminiApiKey });
  return client;
}

export type GenerateParams = Parameters<GoogleGenAI["models"]["generateContent"]>[0];

/** generateContent with exponential backoff on 503 / 429 (per-minute) / transient network errors. */
export async function generateWithRetry(params: GenerateParams, maxAttempts = 4) {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await getGenai().models.generateContent(params);
    } catch (err: unknown) {
      lastErr = err;
      const status =
        typeof err === "object" && err !== null && "status" in err
          ? Number((err as { status: unknown }).status)
          : 0;
      const msg = err instanceof Error ? err.message : String(err);
      const causeCode =
        typeof err === "object" &&
        err !== null &&
        "cause" in err &&
        typeof (err as { cause?: { code?: string } }).cause?.code === "string"
          ? (err as { cause: { code: string } }).cause.code
          : "";
      const isDailyQuota =
        status === 429 && (msg.includes("PerDay") || msg.includes("GenerateRequestsPerDay"));
      const isTransientNetwork =
        msg.includes("fetch failed") ||
        ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "UND_ERR_SOCKET"].includes(causeCode);

      if (
        !isDailyQuota &&
        (status === 503 || status === 429 || isTransientNetwork) &&
        attempt < maxAttempts
      ) {
        const delayMs = 2000 * 2 ** (attempt - 1);
        console.warn(
          `Gemini transient error (${status || causeCode || msg}) on attempt ${attempt}, retrying in ${delayMs}ms...`
        );
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
