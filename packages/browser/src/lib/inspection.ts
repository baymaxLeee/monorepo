import type { JSONSchema7 } from "@ai-sdk/provider";
import { z } from "zod";

import snapshot from "../tools/snapshot.js";
import type { BrowserToolContext } from "./browser.js";
import { condition, timeout } from "./condition.js";
import { inspect, READ_BATCH_SIZE } from "./reads.js";

const view = z.object({
  snapshot: z.string(),
  refs: z.record(z.string().regex(/^e\d+$/u), z.object({ role: z.string(), name: z.string().optional() })),
});
const properties = [
  "width",
  "max-width",
  "height",
  "max-height",
  "box-sizing",
  "padding-left",
  "padding-right",
  "overflow-x",
  "overflow-y",
  "text-overflow",
  "white-space",
  "text-wrap-mode",
  "overflow-wrap",
  "word-break",
  "font-size",
  "line-height",
  "-webkit-line-clamp",
  "direction",
];

// A locale switch can finish after the click, without ever showing a loading indicator.
// Only read the language while waiting. Taking snapshots here would invalidate refs.
async function pageLanguage(ctx: BrowserToolContext, input: Record<string, unknown>) {
  const expected = typeof input.waitForLang === "string" ? input.waitForLang.toLowerCase() : undefined;
  const { wait, ready } = condition(ctx, input.timeoutMs);
  for (;;) {
    const { value } = await ctx.call("agent_browser_get_attr", { selector: "html", name: "lang" }, ctx.abortSignal);
    const lang = typeof value === "string" ? value : null;
    if (!expected) return lang;
    const actual = lang?.toLowerCase();
    if (actual === expected || actual?.startsWith(expected + "-")) {
      ready();
      return lang;
    }
    await wait("change");
  }
}

/** Keep the full inventory, but project the hundreds of computed properties before crossing the program bridge. */
export const inspectView = {
  name: "inspect_view",
  core: true,
  effect: "read" as const,
  description:
    "Inspect language, static text and fresh refs. Set measure:true for boxes and layout CSS across all refs.",
  inputSchema: {
    type: "object",
    properties: {
      selector: { type: "string", minLength: 1 },
      measure: { type: "boolean" },
      waitForLang: { type: "string", pattern: "^[a-zA-Z0-9]+(-[a-zA-Z0-9]+)*$" },
      timeoutMs: timeout,
    },
    additionalProperties: false,
  } satisfies JSONSchema7,
  async invoke(input: Record<string, unknown>, ctx: BrowserToolContext) {
    const lang = await pageLanguage(ctx, input);
    const { snapshot: text, refs } = view.parse(
      await snapshot.invoke(
        {
          selector: input.selector,
          interactive: false,
          compact: true,
        },
        ctx,
      ),
    );
    const targets = Object.entries(refs).map(([id, ref]) => ({ selector: "@" + id, ...ref }));
    if (!input.measure) return { lang, snapshot: text, elements: targets };
    const elements = [];
    for (let i = 0; i < targets.length; i += READ_BATCH_SIZE) {
      const chunk = targets.slice(i, i + READ_BATCH_SIZE);
      const rows = await inspect(
        ctx,
        chunk.map((item) => item.selector),
        ["box", "styles"],
      );
      for (const [index, target] of chunk.entries()) {
        const { box, styles } = rows[index]!;
        elements.push({
          ...target,
          box: box ?? null,
          styles: styles
            ? Object.fromEntries(properties.filter((p) => Object.hasOwn(styles, p)).map((p) => [p, styles[p]]))
            : null,
        });
      }
    }
    return { lang, snapshot: text, elements };
  },
};
