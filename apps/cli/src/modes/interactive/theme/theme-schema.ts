import { z } from "zod";

import { THEME_TOKENS, type ThemeColorValues, type ThemeTokenDescriptors } from "./theme-tokens.ts";

const ColorValueSchema = z.union([z.string(), z.int().min(0).max(255)]);
type ThemeColorValue = z.infer<typeof ColorValueSchema>;

function themeTokenProperties(tokens: ThemeTokenDescriptors) {
  const properties: Record<string, z.ZodType> = {};
  for (const [name, descriptor] of Object.entries(tokens)) {
    properties[name] = descriptor.fallback === undefined ? ColorValueSchema : ColorValueSchema.optional();
  }
  return properties;
}

const ThemeColorsSchema = z
  .strictObject(themeTokenProperties(THEME_TOKENS))
  .transform((colors) => colors as ThemeColorValues<ThemeColorValue>);

const ThemeJsonSchema = z.object({
  name: z.string().regex(/^[^/\p{Cc}]+$/u),
  appearance: z.enum(["dark", "light"]).optional(),
  vars: z.record(z.string(), ColorValueSchema).optional(),
  colors: ThemeColorsSchema,
});

export type ValidatedThemeJson = z.infer<typeof ThemeJsonSchema>;

export function validateThemeJson(label: string, json: unknown): ValidatedThemeJson {
  const parsed = ThemeJsonSchema.safeParse(json);
  if (!parsed.success) throw new Error("Invalid theme " + label + ": " + parsed.error.message);
  return parsed.data;
}
