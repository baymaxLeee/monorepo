import { describe, expect, test } from "vitest";

import type { LocalUserMessagePart } from "../contracts/bridge.generated";
import { parseLocalUserMessageParts } from "../electron/local-user-message";

describe("local user message admission", () => {
  test("accepts native text and referenced image parts", () => {
    const parts: LocalUserMessagePart[] = [
      { type: "text", text: "检查附件" },
      {
        type: "file",
        mediaType: "image/png",
        filename: "photo.png",
        ref: "/private/attachments/photo.png",
      },
    ];
    expect(parseLocalUserMessageParts(parts)).toEqual(parts);
  });

  test("accepts the interleaved parts produced by eight referenced attachments", () => {
    const parts: LocalUserMessagePart[] = [{ type: "text", text: "开始" }];
    for (let index = 0; index < 8; index++) {
      parts.push({
        type: "file",
        mediaType: "image/png",
        filename: `${index}.png`,
        ref: `/private/attachments/${index}.png`,
      });
      parts.push({ type: "text", text: `继续 ${index}` });
    }
    expect(parseLocalUserMessageParts(parts)).toEqual(parts);
  });

  test("accepts ordinary file references for workspace-tool projection", () => {
    const parts: LocalUserMessagePart[] = [
      { type: "file", mediaType: "text/plain", filename: "note.txt", ref: "/private/attachments/note.txt" },
    ];
    expect(parseLocalUserMessageParts(parts)).toEqual(parts);
  });

  test("rejects remote, data and malformed attachment references", () => {
    expect(() =>
      parseLocalUserMessageParts([
        { type: "file", mediaType: "image/png", filename: "photo.png", ref: "https://example.com/brief.txt" },
      ]),
    ).toThrow("文件引用");
    expect(() =>
      parseLocalUserMessageParts([
        { type: "file", mediaType: "image/png", filename: "photo.png", ref: "data:image/png;base64,aGVsbG8=" },
      ]),
    ).toThrow("文件引用");
    expect(() =>
      parseLocalUserMessageParts([
        { type: "file", mediaType: "image/png", filename: "photo.png", ref: "bad\u0000path" },
      ]),
    ).toThrow("文件引用");
  });
});
