import assert from "node:assert/strict";
import test from "node:test";
import { escapeControls, sanitizeInline } from "./terminal-text.ts";

test("escapeControls preserves ordinary text, Unicode, tabs and line feeds", () => {
  const text = "plain\t中文\n🙂";
  assert.equal(escapeControls(text), text);
});

test("escapeControls displays C0 and C1 controls as four lowercase hex digits", () => {
  assert.equal(
    escapeControls("a\u0000\u001b\rb\u007f\u009bc"),
    "a\\u0000\\u001b\\u000db\\u007f\\u009bc",
  );
});

test("escapeControls displays bidi controls and Unicode line separators", () => {
  assert.equal(
    escapeControls(
      "\u061c\u200e\u200f\u2028\u2029\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\t\nعربي",
    ),
    "\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069\t\nعربي",
  );
});

test("sanitizeInline removes complete CSI sequences and preserves following text", () => {
  assert.equal(sanitizeInline("safe\u001b[31mred\u001b[0m\u009b2J"), "safered");
  assert.equal(sanitizeInline("\u001b\u001b[31mHello"), "Hello");
  assert.equal(sanitizeInline("a\u009b31mb\u009b0mc"), "abc");
});

test("sanitizeInline removes OSC hyperlinks and retains their visible labels", () => {
  assert.equal(sanitizeInline("a\u001b]8;;https://x\u0007link\u001b]8;;\u0007b"), "alinkb");
  assert.equal(sanitizeInline("a\u001b]8;;https://x\u001b\\link\u001b]8;;\u001b\\b"), "alinkb");
  assert.equal(sanitizeInline("a\u001b]8;;https://x"), "a");
});

test("sanitizeInline removes other escape sequences including their payload", () => {
  assert.equal(sanitizeInline("a\u001b]0;evil title\u0007b\u001b]8;;http://x\u001b\\c"), "abc");
  assert.equal(
    sanitizeInline("a\u001b_pi:c\u0007b\u001bP1$r0m\u001b\\c\u009fpayload\u009cd"),
    "abcd",
  );
  assert.equal(sanitizeInline("a\u001bXpayload\u009cb\u001b^payload\u001b\\c\u001b7d"), "abcd");
});

test("sanitizeInline turns line breaks and tabs into spaces", () => {
  assert.equal(sanitizeInline("one\ntwo\tthree\r"), "one two three ");
  assert.equal(sanitizeInline("a\u2028b\u2029c"), "a b c");
});

test("sanitizeInline removes bare controls and bidi formatting characters", () => {
  assert.equal(sanitizeInline("a\u0007b\u007fc\u202egfedcba\u202c"), "abcgfedcba");
  assert.equal(sanitizeInline("a\u0000\u0085\u200e\u200f\u202a\u2066b\u2069\u061cعربي"), "abعربي");
});

test("sanitizeInline preserves ordinary text and Unicode", () => {
  assert.equal(sanitizeInline("plain 中文 🙂"), "plain 中文 🙂");
});
