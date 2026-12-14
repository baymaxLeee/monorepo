import { describe, expect, test } from "vitest";

import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { colorEnabled, setTheme } from "../src/modes/interactive/theme/theme.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const BG_RESET = "\x1b[49m";

describe("UserMessageComponent", () => {
  test("keeps user message height stable while moving closing OSC markers off line end", () => {
    setTheme("dark");

    const component = new UserMessageComponent("hello");
    const lines = component.render(20);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain(OSC133_ZONE_START);
    expect(lines[0].endsWith(BG_RESET)).toBe(colorEnabled);
    expect(lines[0]).not.toContain(OSC133_ZONE_END);
    expect(lines[1]).toContain("hello");
    expect(lines[2].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
    expect(lines[2].endsWith(BG_RESET)).toBe(colorEnabled);
  });

  test("adds OSC 133 zone markers once across repeated renders", () => {
    setTheme("dark");

    const component = new UserMessageComponent("hello");
    const first = component.render(20);
    const second = component.render(20);

    expect(second).toBe(first);
    expect(second[0]!.split(OSC133_ZONE_START)).toHaveLength(2);
    expect(second[2]!.split(OSC133_ZONE_END)).toHaveLength(2);
  });
});
