import { describe, expect, test } from "vitest";

import { type TuiMouseEvent, stripTerminalSequences as stripAnsi } from "#tui";

import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { setTheme } from "../src/modes/interactive/theme/theme.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

describe("AssistantMessageComponent", () => {
  test("adds OSC 133 zone markers to assistant messages without tool calls", () => {
    setTheme("dark");

    const component = new AssistantMessageComponent([{ type: "text", text: "hello" }]);
    const lines = component.render(40);

    expect(lines).not.toHaveLength(0);
    expect(lines[0]).toContain(OSC133_ZONE_START);
    expect(lines[lines.length - 1].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
  });

  test("adds OSC 133 zone markers once across repeated renders", () => {
    setTheme("dark");

    const component = new AssistantMessageComponent([{ type: "text", text: "hello" }]);
    const first = component.render(40);
    const second = component.render(40);

    expect(second).toBe(first);
    expect(second[0]!.split(OSC133_ZONE_START)).toHaveLength(2);
    expect(second[second.length - 1]!.split(OSC133_ZONE_END)).toHaveLength(2);
  });

  test("coalesces adjacent thinking blocks into one hidden thinking label", () => {
    setTheme("dark");

    const component = new AssistantMessageComponent(
      [
        { type: "reasoning", text: "first thought" },
        { type: "reasoning", text: "" },
        { type: "reasoning", text: "second thought" },
        { type: "text", text: "answer" },
      ],
      true,
    );
    const rendered = stripAnsi(component.render(80).join("\n"));

    expect(rendered.match(/Thinking\.\.\./g)).toHaveLength(1);
    expect(rendered).toContain("answer");
  });

  test("renders nothing for hidden thinking with an empty label", () => {
    setTheme("dark");

    const thinkingOnly = new AssistantMessageComponent([{ type: "reasoning", text: "reasoning" }], true, undefined, "");
    expect(thinkingOnly.render(80)).toEqual([]);

    const withText = new AssistantMessageComponent(
      [
        { type: "reasoning", text: "reasoning" },
        { type: "text", text: "answer" },
      ],
      true,
      undefined,
      "",
    );
    expect(withText.render(80).map((line) => stripAnsi(line).trim())).toEqual(["", "answer"]);
  });

  test("keeps label row and spacing for hidden thinking with a label", () => {
    setTheme("dark");

    const component = new AssistantMessageComponent(
      [
        { type: "reasoning", text: "reasoning" },
        { type: "text", text: "answer" },
      ],
      true,
    );
    expect(component.render(80).map((line) => stripAnsi(line).trim())).toEqual(["", "Thinking...", "", "answer"]);
  });

  test("collapses individual thinking runs when clicked", () => {
    setTheme("dark");
    const component = new AssistantMessageComponent([
      { type: "reasoning", text: "first reasoning" },
      { type: "text", text: "answer" },
      { type: "reasoning", text: "second reasoning" },
    ]);
    const width = 80;
    const lines = component.render(width);
    const firstThinkingRow = lines.findIndex((line) => stripAnsi(line).includes("first reasoning"));
    expect(firstThinkingRow).toBeGreaterThanOrEqual(0);
    const event: TuiMouseEvent = {
      type: "click",
      button: "left",
      x: 1,
      y: firstThinkingRow,
      screenX: 1,
      screenY: firstThinkingRow,
      width,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
      clickCount: 1,
    };
    expect(component.handleMouse(event)?.handled).toBe(true);

    const collapsed = stripAnsi(component.render(width).join("\n"));
    expect(collapsed).not.toContain("first reasoning");
    expect(collapsed).toContain("Thinking...");
    expect(collapsed).toContain("second reasoning");
  });

  test("uses configured output padding for text and thinking", () => {
    setTheme("dark");

    const component = new AssistantMessageComponent(
      [
        { type: "text", text: "hello" },
        { type: "reasoning", text: "reasoning" },
      ],
      false,
      undefined,
      "Thinking...",
      1,
    );
    const lines = component.render(80).map((line) => stripAnsi(line));

    expect(lines.some((line) => line.includes(" hello"))).toBe(true);
    expect(lines.some((line) => line.includes(" reasoning"))).toBe(true);

    component.setOutputPad(0);
    const updatedLines = component.render(80).map((line) => stripAnsi(line));
    expect(updatedLines.some((line) => line.startsWith("hello"))).toBe(true);
    expect(updatedLines.some((line) => line.startsWith("reasoning"))).toBe(true);
  });
});
