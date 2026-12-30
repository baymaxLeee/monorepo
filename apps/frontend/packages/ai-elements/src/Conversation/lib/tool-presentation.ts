import type { MCPAppRendererProps } from "@ai-sdk/react";
import { getToolName, type DynamicToolUIPart, type ToolUIPart } from "ai/ui";
import {
  CircleHelpIcon,
  ListChecksIcon,
  BrainIcon,
  FilePenLineIcon,
  FileTextIcon,
  GlobeIcon,
  PaperclipIcon,
  PlugIcon,
  SearchIcon,
  SquareTerminalIcon,
  UsersIcon,
  WrenchIcon,
} from "lucide-react";
import { z } from "zod";

import { isMCPTool, toolUiKind } from "./conversation-messages";
import { parseToolOutcome, toolOutcomePayload } from "./tool-outcome";

export function toolRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function toolLabel(name: string, value: unknown) {
  const target = typeof value === "string" ? value.trim() : "";
  return target && target !== name ? name + " " + target : name;
}

export function subagentPresentation(part: ToolUIPart | DynamicToolUIPart) {
  const name = getToolName(part);
  const input = toolRecord(part.input);
  const result = part.state === "output-available" ? part.output : undefined;
  // Queries return a ToolOutcome. Durable delegation commands return the
  // committed receipt directly, so a dispatch is distinct from child success.
  const outcome = parseToolOutcome(result);
  const output = toolRecord(outcome ? toolOutcomePayload(outcome) : result);
  const completed = part.state === "output-available" && !part.preliminary && outcome?.status !== "running";
  const failed = part.state === "output-error" || part.state === "output-denied" || outcome?.ok === false;
  const message = typeof input.message === "string" ? input.message : undefined;
  const taskName = typeof input.task_name === "string" ? input.task_name : undefined;
  const target = typeof input.target === "string" && input.target !== output.taskId ? input.target : "";
  const title = toolLabel(name, part.title || (name === "spawn_agent" ? taskName : target));
  return { name, output, outcome, completed, failed, message, taskName, target, title };
}

export function terminalResult(output: unknown) {
  const outcome = parseToolOutcome(output);
  const payload = outcome ? toolOutcomePayload(outcome) : output;
  const data = toolRecord(payload);
  return {
    exitCode: typeof data.exit_code === "number" ? data.exit_code : undefined,
    stdout: typeof data.output === "string" ? data.output : "",
    backgrounded: typeof data.session_id === "number",
    failure: outcome?.ok === false ? outcome.error.message : undefined,
  };
}

export function terminalCommand(input: unknown) {
  const args = toolRecord(input);
  if (typeof args.command === "string") return args.command;
  return typeof args.session_id === "number" ? "终端 " + args.session_id : "运行命令";
}

function website(value: unknown, includePath = false) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === "http:" || url.protocol === "https:") {
    return url.host + (includePath && url.pathname !== "/" ? url.pathname : "");
  }
  return undefined;
}

export function terminalAction(command: string, title?: string, toolName = "bash") {
  const action = command.trim().replace(/^cd\s+(?:"[^"]+"|'[^']+'|[^\s;&]+)\s*(?:&&|;)\s*/u, "");
  const name = action.match(/^(?:\S*\/)?([\w.+-]+)(?:\s|$)/u)?.[1];
  const request = name === "curl" || name === "wget";
  const target = request ? website(action.match(/https?:\/\/[^\s'"<>]+/u)?.[0]) : undefined;
  const script = /[\r\n]|<<|\s[|;&]/u.test(action) || action.length > 64;
  const detail = request || script ? [name, target].filter(Boolean).join(" ") : action;
  const icon = request ? GlobeIcon : name === "rg" || name === "grep" ? SearchIcon : SquareTerminalIcon;
  return { icon, target, title: toolLabel(toolName, title || detail) };
}

const searchPolicy = z.object({ sourceProjection: z.object({ kind: z.enum(["url-results", "document-results"]) }) });
export function searchResultKind(agent: unknown) {
  if (!agent || typeof agent !== "object" || !("sourceProjection" in agent)) return undefined;
  return searchPolicy.safeParse(agent).data?.sourceProjection.kind;
}

export function toolTitle(part: ToolUIPart | DynamicToolUIPart) {
  const name = getToolName(part);
  const kind = toolUiKind(part);
  if (kind === "subagent") return subagentPresentation(part).title;
  if (kind === "terminal" && part.state !== "approval-requested")
    return terminalAction(terminalCommand(part.input), part.title, name).title;
  const args = toolRecord(part.input);
  if (searchResultKind(part.toolMetadata?.agent)) return toolLabel(name, args.query);
  if (part.title?.trim()) return toolLabel(name, part.title);
  switch (name) {
    case "read_file":
    case "write_file":
    case "read_skill_file":
      return toolLabel(name, args.path);
    case "load_skill":
      return toolLabel(name, args.name);
    case "load_plugin":
      return toolLabel(name, args.id);
    case "web_fetch":
    case "browser__open":
    case "browser__open_isolated":
      return toolLabel(name, website(args.url, name === "web_fetch"));
    default:
      return name;
  }
}

// Prefer a user-recognizable source over the command used to process it.
export function hasSourceTarget(part: ToolUIPart | DynamicToolUIPart) {
  if (searchResultKind(part.toolMetadata?.agent)) return true;
  if (toolUiKind(part) === "terminal") return !!terminalAction(terminalCommand(part.input)).target;
  const name = getToolName(part);
  return name === "web_fetch" || name === "browser__open" || name === "browser__open_isolated";
}

export function toolIcon(part: ToolUIPart | DynamicToolUIPart) {
  const name = getToolName(part);
  const kind = toolUiKind(part);
  if (kind === "terminal") return terminalAction(terminalCommand(part.input)).icon;
  if (kind === "ask-user") return CircleHelpIcon;
  if (kind === "todo-list") return ListChecksIcon;
  if (kind === "artifact") return PaperclipIcon;
  if (kind === "subagent") return UsersIcon;
  if (searchResultKind(part.toolMetadata?.agent) || name.includes("search")) return SearchIcon;
  if (name === "web_fetch" || name.startsWith("browser__")) return GlobeIcon;
  if (name === "apply_patch" || name === "write_file") return FilePenLineIcon;
  if (name === "load_plugin") return PlugIcon;
  if (name.endsWith("_memory")) return BrainIcon;
  if (name.includes("read") || name.includes("fetch") || name === "get_file") return FileTextIcon;
  return WrenchIcon;
}

const viewResult = z.object({
  ok: z.literal(true),
  status: z.literal("completed"),
  data: z.looseObject({
    content: z.array(z.unknown()),
    _meta: z.looseObject({
      mcpAppResource: z.object({
        callback: z.object({ pluginId: z.string().min(1), tool: z.string().min(1) }).optional(),
        uri: z.string().startsWith("ui://"),
        mimeType: z.literal("text/html;profile=mcp-app"),
        html: z.string(),
      }),
    }),
  }),
});

export function readMCPAppView(part: MCPAppRendererProps["part"]) {
  if (part.state !== "output-available" || part.preliminary || !isMCPTool(part)) return null;
  const result = viewResult.safeParse(part.output);
  if (!result.success) return null;
  const { _meta, ...resultFields } = result.data.data;
  const { mcpAppResource, ...appMeta } = _meta;
  const { callback, ...resource } = mcpAppResource;
  const app = { resourceUri: resource.uri, mimeType: resource.mimeType };
  return {
    resource,
    callback,
    resultFields,
    part: { ...part, toolMetadata: { ...part.toolMetadata, app }, output: { ...resultFields, _meta: appMeta } },
  };
}
