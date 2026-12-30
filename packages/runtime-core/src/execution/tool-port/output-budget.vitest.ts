// Copyright 2026 Vercel, Inc. and contributors. Apache-2.0, see NOTICE.
// Adapted to native SDK outputs. Keep provider annotations and non-text parts.
import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import { describe, expect, it } from "vitest";

import { boundToolModelOutput, DEFAULT_TOOL_OUTPUT_MAX_BYTES, validateToolOutputMaxBytes } from "./output-budget.js";

const utf8ByteLength = (value: string) => Buffer.byteLength(value, "utf8");

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("output-budget", () => {
  it("validates maxBytes and defaults to 100,000 bytes", () => {
    expect(DEFAULT_TOOL_OUTPUT_MAX_BYTES).toBe(100_000);
    expect(validateToolOutputMaxBytes(undefined)).toBe(100_000);
    expect(validateToolOutputMaxBytes(1024)).toBe(1024);
    expect(validateToolOutputMaxBytes(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);

    for (const bad of [0, -1, -100, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => validateToolOutputMaxBytes(bad)).toThrow(RangeError);
    }
  });

  it("passes small text, json, content, and execution-denied outputs through unchanged", () => {
    const text: ToolResultOutput = { type: "text", value: "hello world" };
    const errorText: ToolResultOutput = { type: "error-text", value: "failed" };
    const json: ToolResultOutput = { type: "json", value: { ok: true, items: [1, 2, 3] } };
    const errorJson: ToolResultOutput = {
      type: "error-json",
      value: { code: "E_FAIL", retryable: false },
    };
    const content: ToolResultOutput = {
      type: "content",
      value: [
        { type: "text", text: "summary" },
        {
          type: "file",
          data: { type: "data", data: "aGVsbG8=" },
          mediaType: "image/png",
          filename: "shot.png",
        },
      ],
    };
    const denied: ToolResultOutput = {
      type: "execution-denied",
      reason: "x".repeat(5_000),
    };

    expect(boundToolModelOutput(text, 256)).toBe(text);
    expect(boundToolModelOutput(errorText, 256)).toBe(errorText);
    expect(boundToolModelOutput(json, 256)).toBe(json);
    expect(boundToolModelOutput(errorJson, 256)).toBe(errorJson);
    expect(boundToolModelOutput(content, 256)).toBe(content);
    expect(boundToolModelOutput(denied, 64)).toBe(denied);
  });

  it("truncates oversized text and error-text with head + tail and a single notice within maxBytes", () => {
    const headMarker = "HEAD_START_";
    const tailMarker = "_TAIL_END";
    const huge = `${headMarker}${"a".repeat(60_000)}${tailMarker}`;

    const bounded = boundToolModelOutput({ type: "text", value: huge }, 512);
    expect(bounded.type).toBe("text");
    if (bounded.type === "text") {
      expect(utf8ByteLength(bounded.value)).toBeLessThanOrEqual(512);
      expect(bounded.value.startsWith(headMarker)).toBe(true);
      expect(bounded.value.endsWith(tailMarker)).toBe(true);
      expect(bounded.value).toContain("truncated");
      expect(bounded.value).toContain("budget 512 bytes");
    }

    const boundedErr = boundToolModelOutput({ type: "error-text", value: huge }, 512);
    expect(boundedErr.type).toBe("error-text");
    if (boundedErr.type === "error-text") {
      expect(utf8ByteLength(boundedErr.value)).toBeLessThanOrEqual(512);
      expect(boundedErr.value.startsWith(headMarker)).toBe(true);
      expect(boundedErr.value.endsWith(tailMarker)).toBe(true);
    }
  });

  it("converts oversized json and error-json to bounded text/error-text while preserving small json", () => {
    const small: ToolResultOutput = { type: "json", value: { ok: true, count: 42 } };
    expect(boundToolModelOutput(small, 512)).toBe(small);

    const bigJson: ToolResultOutput = {
      type: "json",
      value: { prefix: "START", data: "z".repeat(2_000), suffix: "FINISH" },
    };
    const boundedJson = boundToolModelOutput(bigJson, 300);
    expect(boundedJson.type).toBe("text");
    if (boundedJson.type === "text") {
      expect(utf8ByteLength(boundedJson.value)).toBeLessThanOrEqual(300);
      expect(boundedJson.value).toContain("START");
      expect(boundedJson.value).toContain("FINISH");
      expect(boundedJson.value).toContain("truncated");
    }

    const bigErrJson: ToolResultOutput = {
      type: "error-json",
      value: { error: "BOOM", trace: "t".repeat(2_000), end: "LAST" },
    };
    const boundedErrJson = boundToolModelOutput(bigErrJson, 300);
    expect(boundedErrJson.type).toBe("error-text");
    if (boundedErrJson.type === "error-text") {
      expect(utf8ByteLength(boundedErrJson.value)).toBeLessThanOrEqual(300);
      expect(boundedErrJson.value).toContain("BOOM");
      expect(boundedErrJson.value).toContain("LAST");
      expect(boundedErrJson.value).toContain("truncated");
    }
  });

  it("shares one window and one notice across multi-part content text while preserving file/media parts", () => {
    const fileA = {
      type: "file" as const,
      data: { type: "data" as const, data: "iVBORw0KGgo=" },
      mediaType: "image/png",
      filename: "first.png",
    };
    const fileB = {
      type: "file" as const,
      data: { type: "url" as const, url: new URL("https://example.com/report.pdf") },
      mediaType: "application/pdf",
      filename: "report.pdf",
    };
    const output: ToolResultOutput = {
      type: "content",
      value: [
        { type: "text", text: `PART0_${"a".repeat(200)}` },
        fileA,
        { type: "text", text: `PART1_${"b".repeat(1_000)}` },
        { type: "text", text: `PART2_${"c".repeat(1_000)}` },
        fileB,
        { type: "text", text: `${"d".repeat(200)}_PART3` },
      ],
    };

    const bounded = boundToolModelOutput(output, 400);
    expect(bounded.type).toBe("content");
    if (bounded.type === "content") {
      const files = bounded.value.filter((part) => part.type === "file");
      expect(files).toEqual([fileA, fileB]);

      const texts = bounded.value.filter((part) => part.type === "text");
      const combined = texts.map((part) => part.text).join("");
      expect(utf8ByteLength(combined)).toBeLessThanOrEqual(400);
      expect(combined.startsWith("PART0_")).toBe(true);
      expect(combined.endsWith("_PART3")).toBe(true);
      expect(combined.match(/truncated/gu)?.length).toBe(1);
    }

    const exactFirstPart: ToolResultOutput = {
      type: "content",
      value: [
        { type: "text", text: `A_HEAD_${"a".repeat(93)}` },
        { type: "text", text: `${"b".repeat(93)}_B_TAIL` },
      ],
    };
    const boundedExact = boundToolModelOutput(exactFirstPart, 100);
    expect(boundedExact.type).toBe("content");
    if (boundedExact.type === "content") {
      const combined = boundedExact.value
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      expect(utf8ByteLength(combined)).toBeLessThanOrEqual(100);
      expect(combined.startsWith("A_HEAD_")).toBe(true);
      expect(combined.endsWith("_B_TAIL")).toBe(true);
      expect(combined).toContain("truncated");
    }
  });

  it("never splits multi-byte UTF-8 sequences or UTF-16 surrogate pairs and respects tight limits", () => {
    const emojis = "🚀".repeat(500);
    const cjk = "漢".repeat(500);
    const mixed = `é${emojis}€${cjk}😀`;

    for (const limit of [1, 5, 11, 24, 120, 255, 256, 257, 513]) {
      const bounded = boundToolModelOutput({ type: "text", value: mixed }, limit);
      expect(bounded.type).toBe("text");
      if (bounded.type === "text") {
        expect(utf8ByteLength(bounded.value)).toBeLessThanOrEqual(limit);
        expect(hasLoneSurrogate(bounded.value)).toBe(false);
        expect(new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(bounded.value))).toBe(
          bounded.value,
        );
      }
    }
  });
});
