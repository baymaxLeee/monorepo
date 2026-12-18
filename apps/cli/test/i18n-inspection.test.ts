import type { UIMessage } from "ai";
import { expect, it } from "vitest";

import { collectEvidence, decision } from "../examples/i18n/inspection.ts";

const target = new URL("https://qa.example.test/login");
const browser = "mcp__playwright__browser_";

it("limits browser approvals to the selected page and requests review for site interactions", () => {
  const tab = { action: "new", url: target.href };
  expect(decision(browser + "tabs", tab, target, true, false)).toBe("ask");
  expect(decision(browser + "tabs", tab, target, false, false)).toBe("allow");
  expect(decision(browser + "tabs", tab, target, false, true)).toBe("deny");
  expect(decision(browser + "tabs", { ...tab, url: target.href + "/extra" }, target, true, false)).toBe("deny");
  expect(decision(browser + "navigate", { url: target.href }, target, false, false)).toBe("deny");
  expect(decision(browser + "click", {}, target, false, false)).toBe("deny");
  expect(decision(browser + "click", {}, target, true, true)).toBe("ask");
  expect(decision(browser + "click", {}, target, false, true)).toBe("allow");
  expect(decision(browser + "evaluate", {}, target, true, true)).toBe("ask");
  expect(decision(browser + "evaluate", {}, target, false, true)).toBe("deny");
  expect(decision(browser + "take_screenshot", { filename: "file.png" }, target, false, true)).toBe("deny");
  expect(decision("bash", {}, target, false, true)).toBe("deny");
});

function message(status: string): UIMessage {
  return {
    id: "report",
    role: "assistant",
    parts: [
      { type: "text", text: "Opening page" },
      {
        type: "dynamic-tool",
        toolName: browser + "take_screenshot",
        toolCallId: "shot",
        state: "output-available",
        input: {},
        output: {
          status,
          ok: status === "completed",
          data: {
            content: [
              { type: "text", text: "screenshot" },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
            ],
          },
        },
      },
      { type: "text", text: "Panel checked" },
    ],
  };
}

it("archives inline MCP screenshots from the public tool result and only reports subsequent text", () => {
  const { images, report } = collectEvidence([message("completed")]);
  expect(images).toEqual([{ file: "screen-1.png", bytes: Buffer.from("89504e470d0a1a0a", "hex") }]);
  expect(report).toBe("Panel checked");
});

it("does not present a partial tool result or narration as screenshot evidence", () => {
  expect(collectEvidence([message("partial")])).toMatchObject({ images: [], report: "" });
});
