import assert from "node:assert/strict";
import test from "node:test";
import { billedTokens, estimateUsd } from "./pricing.js";
import { loadDepartments } from "./config.js";

const M = 1_000_000;
const DEC = new Date("2026-12-26T12:00:00Z");
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("gemini-3.8-flash uses the published price, and the new one from 1 January 2027", () => {
  const usage = { promptTokenCount: M, candidatesTokenCount: M };
  close(estimateUsd("gemini-3.8-flash", usage, DEC), 0.75 + 3.75);
  close(estimateUsd("gemini-3.8-flash", usage, new Date("2026-12-31T23:59:59Z")), 0.75 + 3.75);
  close(estimateUsd("gemini-3.8-flash", usage, new Date("2027-01-01T00:00:00Z")), 1.5 + 7.5);
  close(estimateUsd("gemini-3.5-flash-lite", usage, DEC), 0.3 + 2.5);
});

test("thinking tokens are billed as output", () => {
  const usage = { promptTokenCount: 0, candidatesTokenCount: M, thoughtsTokenCount: M };
  assert.equal(billedTokens(usage).output, 2 * M);
  close(estimateUsd("gemini-3.8-flash", usage, DEC), 7.5);
});

test("cached input is part of the prompt count and gets the cache price", () => {
  close(estimateUsd("gemini-3.8-flash", { promptTokenCount: M, cachedContentTokenCount: 0.4 * M }, DEC), 0.6 * 0.75 + 0.4 * 0.075);
});

test("long prompts use the higher tier where Google has one", () => {
  close(estimateUsd("gemini-3.1-pro-preview", { promptTokenCount: 200_000 }, DEC), 0.4);
  close(estimateUsd("gemini-3.1-pro-preview", { promptTokenCount: 300_000 }, DEC), 1.2);
});

test("an unknown model is charged at the highest known rate; local models are free", () => {
  close(estimateUsd("gemini-99-ultra", { promptTokenCount: M, candidatesTokenCount: M }, DEC), 24);
  assert.equal(estimateUsd("ollama:qwen2.5:7b", { promptTokenCount: M }, DEC), 0);
});

test("every model configured for a department has a price", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  for (const d of loadDepartments().values()) {
    for (const m of [d.model.lead, d.model.worker, d.model.reviewer]) if (m) estimateUsd(m, {}, DEC);
  }
  assert.equal(warnings.mock.callCount(), 0);
});
