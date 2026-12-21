import type { ToolRenderers } from "../render-utils.ts";
import { createShellRenderers } from "./bash.ts";
import { editRenderers } from "./edit.ts";
import { readRenderers } from "./read.ts";
import { workflowRenderers } from "./workflow.ts";
import { writeRenderers } from "./write.ts";

// Rendering imports no execution implementation or parameter schema.
const builtIn = new Map<string, ToolRenderers>([
  ["bash", createShellRenderers("$")],
  ["workflow", workflowRenderers],
  ["apply_patch", editRenderers],
  ["read_file", readRenderers],
  ["write_file", writeRenderers],
]);
export function getToolRenderer(name: string): ToolRenderers | undefined {
  return builtIn.get(name);
}
