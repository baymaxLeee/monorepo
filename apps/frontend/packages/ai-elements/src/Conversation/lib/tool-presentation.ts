// Copyright 2026 Vercel, Inc. and contributors. Apache-2.0, see NOTICE.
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

function taskAction(name: string, target: string, taskName?: string) {
  switch (name) {
    case "spawn_agent":
      return taskName || "启动子任务";
    case "send_message":
      return target === "parent" ? "向主 Agent 汇报" : "发送消息";
    case "followup_task":
      return target ? `继续子任务 ${target}` : "继续子任务";
    case "wait_agent":
      return "等待子任务";
    case "list_agents":
      return "查看子任务";
    case "interrupt_agent":
      return "中断子任务";
    default:
      return name;
  }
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
  const title = part.title?.trim() || taskAction(name, target, taskName);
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

function website(value: unknown) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === "http:" || url.protocol === "https:") return url.host;
  return undefined;
}

// Display only. The command, arguments and output stay in the expandable terminal.
export function terminalAction(command: string, title?: string) {
  const action = describeCommand(command);
  return { ...action, title: title?.trim() || action.title };
}

function describeCommand(command: string) {
  const action = command.trim().replace(/^cd\s+(?:"[^"]+"|'[^']+'|[^\s;&]+)\s*(?:&&|;)\s*/u, "");
  const name = action.match(/^(?:\S*\/)?([\w.+-]+)(?:\s|$)/u)?.[1];
  if (name === "curl" || name === "wget") {
    const host = website(action.match(/https?:\/\/[^\s'"<>]+/u)?.[0]);
    return { icon: GlobeIcon, target: host, title: host ? "访问 " + host : "请求网页" };
  }
  const script = /[\r\n]|<<|\s[|;&]/u.test(action) || action.length > 64;
  if (name === "date" && !script) return { icon: SquareTerminalIcon, title: "检查日期和时间" };
  if (name === "ps" && script) return { icon: SquareTerminalIcon, title: "检查运行中的进程" };
  if (name === "rg" || name === "grep")
    return { icon: SearchIcon, title: script ? "搜索文件" : "搜索 " + action.slice(name.length).trim() };
  if (!script)
    return {
      icon: SquareTerminalIcon,
      title: action.startsWith("终端 ") || action === "运行命令" ? action : "运行 " + action,
    };
  if (name && /^python(?:[23](?:\.\d+)?)?$/u.test(name)) return { icon: SquareTerminalIcon, title: "运行 Python 脚本" };
  if (name === "node") return { icon: SquareTerminalIcon, title: "运行 Node.js 脚本" };
  const executable = name && !["for", "while", "if", "case", "do"].includes(name) ? name : "Shell 脚本";
  return { icon: SquareTerminalIcon, title: "运行 " + executable };
}

const searchPolicy = z.object({ sourceProjection: z.object({ kind: z.enum(["url-results", "document-results"]) }) });
export function searchResultKind(agent: unknown) {
  if (!agent || typeof agent !== "object" || !("sourceProjection" in agent)) return undefined;
  return searchPolicy.safeParse(agent).data?.sourceProjection.kind;
}

function toolLabel(verb: string, value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return verb;
  const detail = String(value).trim();
  return detail ? verb + " " + detail : verb;
}

// Labels may expose only the argument the user needs to identify the action.
// Raw tool input (content, patch bodies, messages) stays behind disclosure.
export function toolTitle(part: ToolUIPart | DynamicToolUIPart) {
  const kind = toolUiKind(part);
  if (kind === "subagent") return subagentPresentation(part).title;
  const args = toolRecord(part.input);
  const search = searchResultKind(part.toolMetadata?.agent);
  if (search) {
    const scope = search === "document-results" ? "知识库检索" : "网页检索";
    return typeof args.query === "string" && args.query ? scope + " · " + args.query : scope;
  }
  if (kind === "terminal" && part.state !== "approval-requested")
    return terminalAction(terminalCommand(part.input), part.title).title;
  if (part.title) return part.title;
  switch (getToolName(part)) {
    case "read_file":
      return toolLabel("读取", args.path);
    case "write_file":
      return toolLabel("写入", args.path);
    case "apply_patch":
      return "应用补丁";
    case "ask_user":
      return "询问用户";
    case "update_plan":
      return "更新计划";
    case "tool_search":
      return "查找工具";
    case "load_skill":
      return toolLabel("加载技能", args.name);
    case "read_skill_file":
      return toolLabel("读取技能文件", args.path);
    case "load_plugin":
      return toolLabel("加载插件", args.id === "browser@builtin" ? "浏览器" : args.id);
    case "browser__open":
    case "browser__open_isolated":
      return toolLabel("打开网页", website(args.url));
    case "browser__get_text":
    case "browser__read":
      return "读取网页";
    case "browser__eval":
      return "检查页面内容";
    case "browser__click":
      return "点击页面元素";
    case "browser__snapshot":
      return "检查网页结构";
    case "browser__screenshot":
      return "截取网页";
    case "desktop__screenshot":
      return "截取屏幕";
    case "workflow":
      return "执行自动化操作";
    case "desktop__sequence":
      return "操作桌面";
    case "read_memory":
      return "读取记忆";
    case "save_memory":
      return "保存记忆";
    case "remove_memory":
      return "移除记忆";
    case "upload_artifacts":
      return "上传文件";
    case "publish_artifact":
      return "发布文件";
    case "generate_images":
      return "生成图片";
    default:
      return getToolName(part).replace(/[_-]+/gu, " ").trim();
  }
}

// Prefer a user-recognizable source over the command used to process it.
export function hasSourceTarget(part: ToolUIPart | DynamicToolUIPart) {
  if (searchResultKind(part.toolMetadata?.agent)) return true;
  if (toolUiKind(part) === "terminal") return !!terminalAction(terminalCommand(part.input)).target;
  const name = getToolName(part);
  return name === "browser__open" || name === "browser__open_isolated";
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
  if (name.startsWith("browser__")) return GlobeIcon;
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
