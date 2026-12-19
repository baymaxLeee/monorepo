import type { UIMessage } from "ai";
import { expect, it } from "vitest";

import { collectEvidence, decision } from "../examples/i18n/inspection.ts";

const target = new URL("https://qa.example.test/login");
const browser = "browser__";

it("limits browser approvals to the selected page and requests review for site interactions", () => {
  const tab = { url: target.href, isolated: true };
  expect(decision(browser + "open", { url: target.href }, target, false, false)).toBe("deny");
  expect(decision(browser + "open", { ...tab, isolated: false }, target, true, false)).toBe("deny");
  expect(decision(browser + "open", tab, target, true, false)).toBe("ask");
  expect(decision(browser + "open", tab, target, false, false)).toBe("allow");
  expect(decision(browser + "open", tab, target, false, true)).toBe("deny");
  expect(decision(browser + "open", { ...tab, url: target.href + "/extra" }, target, true, false)).toBe("deny");
  expect(decision(browser + "tab_new", { url: target.href }, target, false, false)).toBe("deny");
  expect(decision(browser + "click", {}, target, false, false)).toBe("deny");
  expect(decision(browser + "click", {}, target, true, true)).toBe("ask");
  expect(decision(browser + "click", {}, target, false, true)).toBe("allow");
  const program = { js: "return await tools.snapshot({})" };
  expect(decision(browser + "code_mode", program, target, false, false)).toBe("deny");
  expect(decision(browser + "code_mode", program, target, false, true)).toBe("allow");
  expect(decision(browser + "code_mode", program, target, true, true)).toBe("ask");
  expect(decision(browser + "eval", {}, target, true, true)).toBe("ask");
  expect(decision(browser + "eval", {}, target, false, true)).toBe("deny");
  expect(decision(browser + "screenshot", { path: "file.png" }, target, false, true)).toBe("deny");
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
        toolName: browser + "screenshot",
        toolCallId: "shot",
        state: "output-available",
        input: {},
        output: {
          status,
          ok: status === "completed",
          data: {
            imageDataUrl: "data:image/png;base64,iVBORw0KGgo=",
          },
        },
      },
      { type: "text", text: "Panel checked" },
    ],
  };
}

it("archives inline browser screenshots from the public tool result and only reports subsequent text", () => {
  const { images, report } = collectEvidence([message("completed")]);
  expect(images).toEqual([{ file: "screen-1.png", bytes: Buffer.from("89504e470d0a1a0a", "hex") }]);
  expect(report).toBe("Panel checked");
});

it("does not present a partial tool result or narration as screenshot evidence", () => {
  expect(collectEvidence([message("partial")])).toMatchObject({ images: [], report: "" });
});

it("attributes only completed program actions to the host's step list, never to generated code or page data", () => {
  const calls = ["failed", "completed"].map((status) => ({
    type: "dynamic-tool" as const,
    toolName: browser + "code_mode",
    toolCallId: status,
    state: "output-available" as const,
    input: { js: 'await tools.click({selector:"button"})' },
    output: { status, data: { result: { steps: ["click"] }, steps: ["select", "snapshot"] } },
  }));
  const evidence = collectEvidence([{ id: "program", role: "assistant", parts: calls }]);
  expect(evidence.calls.map((call) => call.steps)).toEqual([[], ["select", "snapshot"]]);
  expect(evidence.images).toHaveLength(0);
});
