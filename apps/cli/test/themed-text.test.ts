import { afterEach, describe, expect, it } from "vitest";

import { ThemedText } from "../src/modes/interactive/components/themed-text.ts";
import { colorEnabled, setTheme, theme } from "../src/modes/interactive/theme/theme.ts";

afterEach(() => {
  setTheme("dark");
});

describe("ThemedText", () => {
  it("builds lazily and rebuilds with the current theme after invalidation", () => {
    setTheme("dark");
    let builds = 0;
    const text = new ThemedText(() => {
      builds++;
      return theme.fg("accent", "hello");
    });
    expect(builds).toBe(0);
    const dark = text.render(20).join("");

    setTheme("light");
    expect(text.render(20).join("")).toBe(dark);
    text.invalidate();
    expect(text.render(20).join("")).toContain(colorEnabled ? theme.getFgAnsi("accent") : "hello");
    expect(builds).toBe(2);
  });
});
