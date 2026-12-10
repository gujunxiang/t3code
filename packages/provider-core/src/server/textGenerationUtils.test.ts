import { describe, expect, it } from "vite-plus/test";

import {
  limitSection,
  sanitizeCommitSubject,
  sanitizePromptSuggestion,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

describe("limitSection", () => {
  it("cuts a long section without splitting an emoji", () => {
    expect(limitSection(`${"a".repeat(9)}🚀 more`, 10)).toBe(`${"a".repeat(9)}\n\n[truncated]`);
  });
});

describe("sanitizeCommitSubject", () => {
  // regression: #19181 truncation split grapheme clusters at the subject limit
  it.each([
    { name: "an emoji", prefixLength: 71, character: "🚀" },
    { name: "an accented character", prefixLength: 71, character: "e\u0301" },
    { name: "a joined emoji", prefixLength: 65, character: "👨‍👩‍👧‍👦" },
  ])("keeps $name intact at the subject limit", ({ prefixLength, character }) => {
    const prefix = "a".repeat(prefixLength);

    expect(sanitizeCommitSubject(`${prefix}${character} more`)).toBe(prefix);
  });
});

describe("sanitizeThreadTitle", () => {
  it.each([{ raw: '"Fix login redirect"', expected: "Fix login redirect" }])(
    "unwraps only a quote pair around the whole title: $raw",
    ({ raw, expected }) => {
      expect(sanitizeThreadTitle(raw)).toBe(expected);
    },
  );

  it("does not split a flag at the truncation point", () => {
    const prefix = "a".repeat(115);
    expect(sanitizeThreadTitle(`${prefix}🇺🇸 and more words`)).toBe(`${prefix}...`);
  });
});

describe("sanitizePromptSuggestion", () => {
  it("normalizes single-line suggestions and unwraps matching quotes", () => {
    expect(sanitizePromptSuggestion('  "Run the unit tests next"\nsecond line  ')).toBe(
      "Run the unit tests next",
    );
    expect(sanitizePromptSuggestion("帮我  跑一下   测试")).toBe("帮我 跑一下 测试");
  });

  it.each(["", "   ", "NONE", "none.", "N/A", "null", "No suggestion!", "a".repeat(201)])(
    "returns null for empty, sentinel, or overly long output: %j",
    (raw) => {
      expect(sanitizePromptSuggestion(raw)).toBeNull();
    },
  );
});
