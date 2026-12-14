import { z } from "zod";

import { Key, type KeyId } from "#tui";

const modifiers = ["ctrl", "shift", "alt", "super"] as const;
const baseKeyPattern = `(?:[a-z0-9]|${Object.values(Key)
  .flatMap((value) => (typeof value === "string" ? [value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")] : []))
  .join("|")})`;
const duplicateModifierPattern = modifiers.map((modifier) => `${modifier}\\+.*${modifier}\\+`).join("|");

const keyPattern = new RegExp(
  `^(?!.*(?:${duplicateModifierPattern}))(?:(?:${modifiers.join("|")})\\+){0,4}${baseKeyPattern}$`,
);
const KeyIdSchema = z.custom<KeyId>((value) => typeof value === "string" && keyPattern.test(value));
export const KeybindingValueSchema = z.union([KeyIdSchema, z.array(KeyIdSchema)]);
