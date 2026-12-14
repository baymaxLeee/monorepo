import { basename, dirname } from "node:path";

import { Text } from "#tui";

import { keyHint, keyText } from "../../../modes/interactive/components/keybinding-hints.ts";
import { getLanguageFromPath, highlightCode, type Theme } from "../../../modes/interactive/theme/theme.ts";
import { formatPathRelativeToCwdOrAbsolute, resolvePath } from "../../../utils/paths.ts";
import {
  clean,
  formatReadLineRange,
  renderToolPath,
  replaceTabs,
  str,
  type ToolRenderers,
  type ToolRenderResultOptions,
  type ToolResult,
} from "../render-utils.ts";
interface CompactReadClassification {
  kind: "resource" | "skill";
  label: string;
}
const COMPACT_RESOURCE_FILE_NAMES = new Set(["AGENTS.md"]);
type ReadRenderArgs = { path?: string; offset?: unknown; limit?: unknown };
function styledReadLineRange(args: ReadRenderArgs | undefined, theme: Theme): string {
  const range = formatReadLineRange(args?.offset, args?.limit);
  return range ? theme.fg("warning", range) : "";
}
function formatReadCall(args: ReadRenderArgs | undefined, theme: Theme, cwd: string): string {
  const pathDisplay = renderToolPath(str(args?.path), theme, cwd);
  return `${theme.fg("toolTitle", theme.bold("read"))} ${pathDisplay}${styledReadLineRange(args, theme)}`;
}
function trimTrailingEmptyLines(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") {
    end--;
  }
  return lines.slice(0, end);
}
function getCompactReadClassification(
  args: ReadRenderArgs | undefined,
  cwd: string,
): CompactReadClassification | undefined {
  const rawPath = str(args?.path);
  if (!rawPath) return undefined;

  const absolutePath = resolvePath(rawPath, clean(cwd));
  const fileName = basename(absolutePath);
  if (fileName === "SKILL.md") {
    return { kind: "skill", label: basename(dirname(absolutePath)) || fileName };
  }

  if (COMPACT_RESOURCE_FILE_NAMES.has(fileName)) {
    return { kind: "resource", label: formatPathRelativeToCwdOrAbsolute(absolutePath, clean(cwd)) };
  }

  return undefined;
}
function formatCompactReadCall(
  classification: CompactReadClassification,
  args: ReadRenderArgs | undefined,
  theme: Theme,
): string {
  const expandHint = theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`);
  if (classification.kind === "skill") {
    return (
      theme.fg("customMessageLabel", `\x1b[1m[skill]\x1b[22m `) +
      theme.fg("customMessageText", classification.label) +
      styledReadLineRange(args, theme) +
      expandHint
    );
  }

  return (
    theme.fg("toolTitle", theme.bold(`read ${classification.kind}`)) +
    " " +
    theme.fg("accent", classification.label) +
    styledReadLineRange(args, theme) +
    expandHint
  );
}
function formatReadResult(
  args: ReadRenderArgs | undefined,
  result: ToolResult,
  options: ToolRenderResultOptions,
  theme: Theme,
): string {
  const isError = result.isError;
  if (!options.expanded && !isError) return "";
  const rawPath = str(args?.path);
  const output = result.text;
  const lang = !isError && rawPath ? getLanguageFromPath(rawPath) : undefined;
  const renderedLines = lang ? highlightCode(replaceTabs(output), lang) : output.split("\n");
  const lines = trimTrailingEmptyLines(renderedLines);
  const maxLines = options.expanded ? lines.length : 10;
  const displayLines = lines.slice(0, maxLines);
  const remaining = lines.length - maxLines;
  let text = `\n${displayLines.map((line) => (lang ? replaceTabs(line) : theme.fg("toolOutput", replaceTabs(line)))).join("\n")}`;
  if (remaining > 0) {
    text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
  }

  return text;
}
export const readRenderers: ToolRenderers = {
  renderCall(rawArgs, theme, context) {
    const args = rawArgs as ReadRenderArgs | undefined;
    const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
    const classification = !context.expanded ? getCompactReadClassification(args, context.cwd) : undefined;
    text.setText(
      classification ? formatCompactReadCall(classification, args, theme) : formatReadCall(args, theme, context.cwd),
    );
    return text;
  },
  renderResult(result, options, theme, context) {
    const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
    text.setText(formatReadResult(context.args as ReadRenderArgs | undefined, result, options, theme));
    return text;
  },
};
