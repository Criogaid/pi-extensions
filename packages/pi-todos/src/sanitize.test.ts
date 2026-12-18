import { describe, expect, it } from "vitest";
import { sanitizeTerminalText } from "./sanitize.js";

describe("sanitizeTerminalText", () => {
  it("drops complete ANSI/C1 escape sequences without printable remnants or eating following text", () => {
    expect(sanitizeTerminalText("safe\u001b[31mred\u001b[0m\u009b2J")).toBe("safered");
    expect(sanitizeTerminalText("\u001b\u001b[31mHello")).toBe("Hello");
  });

  it("drops OSC, APC, and DCS sequences including their payload", () => {
    expect(sanitizeTerminalText("a\u001b]0;evil title\u0007b\u001b]8;;http://x\u001b\\c")).toBe(
      "abc",
    );
    expect(
      sanitizeTerminalText("a\u001b_pi:c\u0007b\u001bP1$r0m\u001b\\c\u009fpayload\u009cd"),
    ).toBe("abcd");
  });

  it("keeps todo fields on one terminal line", () => {
    expect(sanitizeTerminalText("one\ntwo\tthree\r")).toBe("one two three ");
    expect(sanitizeTerminalText("a\u2028b\u2029c")).toBe("a b c");
  });

  it("removes bare control characters and bidi overrides", () => {
    expect(sanitizeTerminalText("a\u0007b\u007fc\u202egfedcba\u202c")).toBe("abcgfedcba");
  });
});
