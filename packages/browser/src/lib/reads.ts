import type { JSONSchema7 } from "@ai-sdk/provider";
import { z } from "zod";

import type { BrowserToolContext } from "./browser.js";

const box = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
export type Box = z.infer<typeof box>;
const element = z.object({
  box: box.optional(),
  styles: z.record(z.string(), z.string()).optional(),
  text: z.string().optional(),
  value: z.string().optional(),
  checked: z.boolean().optional(),
  visible: z.boolean().optional(),
  enabled: z.boolean().optional(),
  disabled: z.string().nullable().optional(),
  readonly: z.string().nullable().optional(),
  style: z.string().nullable().optional(),
  count: z.number().int().nonnegative().optional(),
});
type Element = z.infer<typeof element>;
type Field = keyof Element;
const fields = ["box", "styles", "text", "value", "checked", "visible", "enabled"] as const;
export const READ_BATCH_SIZE = 20;

function command(selector: string, field: Field) {
  // Batch takes argv. The caller supplies only one positional argument, never
  // flags, a command name, a file path option or an attribute name.
  if (!selector.trim() || selector.trimStart().startsWith("-") || /[\r\n\0]/u.test(selector))
    throw new Error("Expected a selector or a snapshot ref.");
  switch (field) {
    case "checked":
    case "enabled":
    case "visible":
      return ["is", field, selector];
    case "disabled":
    case "style":
    case "readonly":
      return ["get", "attr", selector, field === "disabled" ? "aria-disabled" : field];
    default:
      return ["get", field, selector];
  }
}

const rows = z.array(
  z.object({ index: z.number(), success: z.boolean(), result: z.record(z.string(), z.unknown()).nullable() }),
);

// Native batches do not carry a page boundary. Only fixed observations may
// enter this path; project each result before it reaches a browser program.
export async function inspect(ctx: BrowserToolContext, selectors: string[], requested: readonly Field[]) {
  const queries = selectors.flatMap((selector, index) => {
    const keys: Field[] = selector.startsWith("@") ? [...requested] : ["count", ...requested];
    return keys.map((key) => ({ index, key, args: command(selector, key) }));
  });
  const reply = await ctx.call(
    "agent_browser_batch",
    {
      commands: queries.map((query) => query.args),
      omitCommand: true,
    },
    ctx.abortSignal,
  );
  const parsed = rows.safeParse(reply.rows);
  if (!parsed.success || parsed.data.length !== queries.length) throw new Error("Invalid browser observation.");
  const values: Element[] = selectors.map(() => ({}));
  parsed.data.forEach(({ index, success, result }, position) => {
    if (position !== index || success !== (result !== null)) throw new Error("Invalid browser observation order.");
    if (!result) return;
    const query = queries[position]!;
    const key = query.key;
    const data =
      key === "box" ? result : key === "disabled" || key === "readonly" || key === "style" ? result.value : result[key];
    const value = element.shape[key].unwrap().safeParse(data);
    if (!value.success) throw new Error("Invalid browser observation field.");
    Object.assign(values[query.index]!, { [key]: value.data });
  });
  return values;
}

export const readElements = {
  name: "read_elements",
  core: true,
  description: `Measure up to ${READ_BATCH_SIZE} unique elements in one read. Returns one entry per selector, null if absent or ambiguous.`,
  effect: "read" as const,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      selectors: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: READ_BATCH_SIZE },
      fields: {
        type: "array",
        items: { type: "string", enum: [...fields] },
        minItems: 1,
        maxItems: fields.length,
        uniqueItems: true,
      },
    },
    required: ["selectors", "fields"],
  } satisfies JSONSchema7,
  async invoke(input: Record<string, unknown>, ctx: BrowserToolContext) {
    const selectors = input.selectors as string[];
    const requested = input.fields as (typeof fields)[number][];
    const readings = await inspect(ctx, selectors, requested);
    return readings.map(({ count, ...data }, i) =>
      (selectors[i]!.startsWith("@") || count === 1) && requested.every((key) => key in data) ? data : null,
    );
  },
};
