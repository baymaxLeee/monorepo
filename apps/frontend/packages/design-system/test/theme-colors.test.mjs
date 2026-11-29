import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { expect, test } from "vitest";

test("every public color has an inline utility mapping and an explicit value in each theme", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../src/styles.css"), "utf8");
  const sheet = new CSSStyleSheet();
  // Expose Tailwind's declaration block to the browser's native CSS rule parser.
  sheet.replaceSync(source.replace("@theme inline", "#theme-utilities"));
  const rules = Array.from(sheet.cssRules).filter((rule) => rule instanceof CSSStyleRule);
  const declarations = (selector) => {
    const rule = rules.find((candidate) => candidate.selectorText === selector);
    expect(rule, selector).toBeDefined();
    return rule.style;
  };

  const utilities = declarations("#theme-utilities");
  const light = declarations(":root");
  const dark = declarations(":root.dark");
  const roles = new Set(["--success", "--success-foreground", "--warning", "--warning-foreground"]);
  for (const name of Array.from(utilities)) {
    if (name.startsWith("--color-")) roles.add(name.replace("--color-", "--"));
  }
  for (const theme of [light, dark]) {
    for (const name of Array.from(theme)) {
      if (theme.getPropertyValue(name).includes("var(--color-")) roles.add(name);
    }
  }
  for (const role of roles) {
    expect(light.getPropertyValue(role).trim(), `:root ${role}`).not.toBe("");
    expect(dark.getPropertyValue(role).trim(), `:root.dark ${role}`).not.toBe("");
    expect(utilities.getPropertyValue(`--color-${role.slice(2)}`).trim()).toBe(`var(${role})`);
  }
});
