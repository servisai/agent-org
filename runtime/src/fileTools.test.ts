import assert from "node:assert/strict";
import test from "node:test";
import { editText, readPart } from "./fileTools.js";

test("readPart: the parts together are the whole file", () => {
  const text = Array.from({ length: 5000 }, (_, i) => `line ${i} ${"x".repeat(i % 40)}`).join("\n");
  const parts: string[] = [];
  for (let from = 1; ; ) {
    const part = readPart(text, from);
    parts.push(part.content);
    const next = part.note?.match(/from_line (\d+)/)?.[1];
    if (!next) break;
    from = Number(next);
  }
  assert.ok(parts.length > 1);
  assert.equal(parts.join("\n"), text);
  assert.deepEqual(readPart("a\nb"), { content: "a\nb" });
  assert.deepEqual(readPart(""), { content: "" });
});

test("readPart: a very long line does not block the rest, and a wrong start is explained", () => {
  const part = readPart(`${"x".repeat(50_000)}\nend`);
  assert.equal(part.content.length, 30_000);
  assert.match(part.note ?? "", /too long.*from_line 2/);
  assert.equal(readPart(`${"x".repeat(50_000)}\nend`, 2).content, "end");
  assert.throws(() => readPart("a", 5), /only 1 lines/);
});

test("editText: exact, unambiguous, and safe with special characters", () => {
  assert.equal(editText("a b a", "b", "$&"), "a $& a");
  assert.throws(() => editText("a b a", "a", "c"), /occurs 2 times/);
  assert.equal(editText("a b a", "a", "c", true), "c b c");
  assert.throws(() => editText("a", "z", "c"), /does not occur/);
  assert.throws(() => editText("a", "", "c"), /empty/);
  assert.equal(editText("a\r\nb\r\nc", "a\nb", "x\ny"), "x\r\ny\r\nc");
});
