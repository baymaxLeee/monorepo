import type { UIMessage } from "ai";
import { expect, it } from "vitest";

import { collectEvidence, decision, openedTarget } from "../examples/i18n/inspection.ts";

const target = new URL("https://qa.example.test/login");
const browser = "browser__";

it("limits browser approvals to the selected page and requests review for site interactions", () => {
  const tab = { url: target.href };
  const open = browser + "open_isolated";
  expect(decision(browser + "open", tab, target, false, false)).toBe("deny");
  expect(decision(browser + "open", tab, target, true, false)).toBe("deny");
  expect(decision(open, tab, target, true, false)).toBe("ask");
  expect(decision(open, tab, target, false, false)).toBe("allow");
  expect(decision(open, tab, target, false, true)).toBe("deny");
  expect(decision(open, { url: target.href + "/extra" }, target, true, false)).toBe("deny");
  expect(decision(browser + "tab_new", { url: target.href }, target, false, false)).toBe("deny");
  expect(decision(browser + "click", {}, target, false, false)).toBe("deny");
  expect(decision(browser + "click", {}, target, true, true)).toBe("ask");
  expect(decision(browser + "click", {}, target, false, true)).toBe("allow");
  const program = { plugin: "browser@builtin", js: "return await tools.snapshot({})" };
  for (const plugin of [undefined, "desktop@builtin", "browser@other"]) {
    expect(decision("code_mode", { ...program, plugin }, target, false, true)).toBe("deny");
  }
  expect(decision("code_mode", program, target, false, false)).toBe("deny");
  expect(decision("code_mode", program, target, false, true)).toBe("allow");
  expect(decision("code_mode", program, target, true, true)).toBe("ask");
  expect(decision(browser + "eval", {}, target, true, true)).toBe("ask");
  expect(decision(browser + "eval", {}, target, false, true)).toBe("deny");
  expect(decision(browser + "screenshot", { path: "file.png" }, target, false, true)).toBe("deny");
  expect(decision("bash", {}, target, false, true)).toBe("deny");
});

it("only unlocks inspection after the isolated target opened successfully", () => {
  const opened = (name: string, url = target.href, status = "completed") =>
    openedTarget(
      [
        {
          id: "turn",
          role: "assistant",
          parts: [
            {
              type: "dynamic-tool",
              toolName: browser + name,
              toolCallId: "open",
              input: { url },
              state: "output-available",
              output: { status },
            },
          ],
        },
      ],
      target,
    );
  expect(opened("open")).toBe(false);
  expect(opened("open_isolated", target.href + "/extra")).toBe(false);
  expect(opened("open_isolated", target.href, "failed")).toBe(false);
  expect(opened("open_isolated")).toBe(true);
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
          data: {},
        },
      },
      ...(status === "completed"
        ? [
            {
              type: "data-file" as const,
              id: "screen",
              data: { workspace_path: "screenshots/screen.png", media_type: "image/png" },
            },
          ]
        : []),
      { type: "text", text: "Panel checked" },
    ],
  };
}

it("uses published workspace images and only reports subsequent text", () => {
  const { images, report } = collectEvidence([message("completed")]);
  expect(images).toEqual(["screenshots/screen.png"]);
  expect(report).toBe("Panel checked");
});

it("saves the final Markdown exactly, excluding progress that mentioned the screenshot", () => {
  const turn = message("completed");
  turn.parts.push(
    { type: "text", text: "Reviewing [image](./screenshots/screen.png)" },
    { type: "step-start" },
    { type: "text", text: "The label is clipped. ![English view](./screenshots/screen.png)" },
  );
  expect(collectEvidence([turn]).report).toBe("The label is clipped. ![English view](./screenshots/screen.png)");
});

it("does not present a partial tool result or narration as screenshot evidence", () => {
  expect(collectEvidence([message("partial")])).toMatchObject({ images: [], report: "" });
});

it("attributes only completed program actions to the host's step list, never to generated code or page data", () => {
  const calls = ["failed", "completed"].map((status) => ({
    type: "dynamic-tool" as const,
    toolName: "code_mode",
    toolCallId: status,
    state: "output-available" as const,
    input: { plugin: "browser@builtin", js: 'await tools.click({selector:"button"})' },
    output: { status, data: { result: { steps: ["click"] }, steps: ["select", "snapshot"] } },
  }));
  const evidence = collectEvidence([{ id: "program", role: "assistant", parts: calls }]);
  expect(evidence.calls.map((call) => call.steps)).toEqual([[], ["select", "snapshot"]]);
  expect(evidence.images).toHaveLength(0);
});

it("distinguishes opening the panel, switching and checking in one program from separate observations", () => {
  const inspect = (...programs: string[][]) =>
    collectEvidence([
      {
        id: "turn",
        role: "assistant",
        parts: programs.map((steps, i) => ({
          type: "dynamic-tool" as const,
          toolName: "code_mode",
          toolCallId: String(i),
          state: "output-available" as const,
          input: { plugin: "browser@builtin" },
          output: { status: "completed", data: { steps } },
        })),
      },
    ]);
  expect(inspect(["click", "inspect_view"], ["select", "inspect_view"])).toMatchObject({
    programCalls: 2,
    settingsCheckedInOneProgram: false,
  });
  expect(inspect(["click", "inspect_view", "select"])).toMatchObject({ settingsCheckedInOneProgram: false });
  expect(inspect(["locate", "click", "inspect_view", "select", "inspect_view"])).toMatchObject({
    programCalls: 1,
    settingsCheckedInOneProgram: true,
  });
});
