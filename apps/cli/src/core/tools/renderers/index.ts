import type { ToolRenderers } from "../render-utils.ts";
import { createShellRenderers } from "./bash.ts";
import { codeModeRenderers } from "./code-mode.ts";
import { editRenderers } from "./edit.ts";
import { readRenderers } from "./read.ts";
import { writeRenderers } from "./write.ts";

// Rendering imports no execution implementation or parameter schema.
const builtIn = new Map<string, ToolRenderers>([
  ["bash", createShellRenderers("$")],
  ["code_mode", codeModeRenderers],
  ["apply_patch", editRenderers],
  ["read_file", readRenderers],
  ["write_file", writeRenderers],
]);
export function getToolRenderer(name: string): ToolRenderers | undefined {
  return builtIn.get(name);
}
