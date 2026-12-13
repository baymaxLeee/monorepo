import { stripTerminalSequences } from "#tui";

import { safeText } from "./output";
import { bold, muted } from "./theme";

export function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function text(value: unknown, key: string) {
  const item = field(value, key);
  return typeof item === "string" ? item : "";
}

export function clean(value: string) {
  return safeText(stripTerminalSequences(value)).replaceAll("\t", "  ");
}

export function oneLine(value: string) {
  const [first, rest] = clean(value).trim().split(/\r?\n/, 2);
  return (first ?? "").replace(/\s+/gu, " ") + (rest === undefined ? "" : " …");
}

function formatToolCallWithArgs(title: string, args: unknown, expanded: boolean): string {
  const header = bold(oneLine(title));
  if (args == null) return header;
  const entries =
    typeof args === "object" && !Array.isArray(args) ? Object.entries(args) : ([["args", args]] as [string, unknown][]);
  if (entries.length === 0) return header;
  if (expanded) {
    const lines = entries.map(([key, value]) => {
      const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
      return `  ${key}: ${clean(text).split("\n").join("\n    ")}`;
    });
    return `${header}\n${muted(clean(lines.join("\n")))}`;
  }
  const pairs = entries.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`).join(" ");

  return `${header} ${muted(oneLine(pairs))}`;
}

const labels = new Map([
  ["ask_user", "向你提问"],
  ["request_permissions", "申请权限"],
  ["spawn_agent", "启动子任务"],
  ["followup_task", "追加任务"],
  ["send_message", "发送消息"],
  ["wait_agent", "等待子任务"],
  ["list_agents", "子任务列表"],
  ["interrupt_agent", "停止子任务"],
  ["web_search", "搜索网页"],
  ["web_fetch", "读取网页"],
  ["update_plan", "更新计划"],
  ["tool_search", "查找工具"],
  ["code_mode", "执行代码"],
]);

const taskStates = new Map([
  ["working", "运行中"],
  ["idle", "空闲"],
  ["ended", "已结束"],
  ["queued", "已排队"],
  ["triggered", "已唤起"],
  ["interrupted", "已中断"],
  ["timeout", "等待超时"],
  ["input", "收到新输入"],
  ["activity", "有新进展"],
]);

function taskState(value: unknown) {
  const status = text(value, "status");
  return taskStates.get(status) ?? status;
}

function lines(...parts: (string | undefined)[]) {
  return parts.filter(Boolean).join("\n");
}

function json(value: unknown) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function permissions(value: unknown) {
  const files = field(field(value, "permissions"), "file_system");
  return ["read", "write"]
    .flatMap((key) => {
      const paths = field(files, key);
      return Array.isArray(paths)
        ? paths
            .filter((path): path is string => typeof path === "string")
            .map((path) => (key === "read" ? "读取  " : "写入  ") + path)
        : [];
    })
    .join("\n");
}

interface ToolContent {
  title: string;
  expandedTitle?: string;
  body?: string;
  expandedBody?: string;
  summary?: string;
  outcome?: string;
}

// Use only the public call and result. History and the live stream take this same path.
export function renderTool(name: string, title: string | undefined, input: unknown, result?: unknown): ToolContent {
  const label = labels.get(name);
  const header = (subject = "") => bold(label ?? name) + (subject ? "  " + oneLine(subject) : "");
  const taskId = text(result, "taskId");
  switch (name) {
    case "spawn_agent":
    case "followup_task":
    case "send_message":
    case "interrupt_agent": {
      const message = text(input, "message");
      const target = text(input, name === "spawn_agent" ? "task_name" : "target") || text(result, "name");
      return {
        title: header(target),
        body: oneLine(message),
        expandedBody: lines(message, taskId && "任务 ID  " + taskId),
        outcome: taskState(result),
      };
    }
    case "wait_agent":
    case "list_agents": {
      const tasks = field(result, "tasks");
      const list = (expanded: boolean) =>
        Array.isArray(tasks)
          ? tasks
              .map((task) =>
                [text(task, "name"), taskState(task), expanded && text(task, "taskId")].filter(Boolean).join("  "),
              )
              .join("\n")
          : "";
      const ms = field(input, "timeout_ms");
      return {
        title: header(typeof ms === "number" ? ms / 1000 + "s" : ""),
        outcome: taskState(result),
        summary: name === "list_agents" && Array.isArray(tasks) ? tasks.length + " 个任务" : "",
        body: list(false),
        expandedBody: list(true),
      };
    }
    case "web_search": {
      const results = field(result, "results");
      const list = (expanded: boolean) =>
        Array.isArray(results)
          ? results
              .map((hit) => {
                const url = text(hit, "url");
                const source = expanded ? url : URL.parse(url)?.host || url;
                return lines(
                  [text(hit, "title"), source].filter(Boolean).join("  ·  "),
                  expanded ? text(hit, "snippet") : "",
                );
              })
              .join("\n")
          : "";
      return {
        title: header(text(input, "query")),
        summary: Array.isArray(results) ? results.length + " 条结果" : "",
        body: list(false),
        expandedBody: list(true),
      };
    }
    case "web_fetch":
      return { title: header(text(input, "url")), body: text(result, "content") || json(result) };
    case "update_plan": {
      const plan = field(result, "plan") ?? field(input, "plan");
      const items = Array.isArray(plan)
        ? plan.map((item) => {
            const status = field(item, "status");
            return (status === "completed" ? "✓ " : status === "in_progress" ? "› " : "○ ") + text(item, "step");
          })
        : [];
      return { title: header(), body: lines(text(input, "explanation"), ...items) };
    }
    case "request_permissions": {
      const scope = field(result, "scope");
      const reason = text(input, "reason");
      return {
        title: header(reason),
        outcome: scope === "session" || scope === "turn" ? "已授权" : undefined,
        summary: scope === "session" ? "本会话" : scope === "turn" ? "本轮" : "",
        body: permissions(result ?? input),
        expandedTitle: reason ? bold(label!) + "  " + clean(reason) : undefined,
      };
    }
    case "ask_user": {
      const questions = field(input, "questions");
      const answers = field(result, "answers");
      const body = Array.isArray(questions)
        ? questions
            .map((question) => {
              const chosen = field(field(answers, text(question, "id")), "answers");
              return Array.isArray(chosen)
                ? (text(question, "header") || text(question, "question")) + "  " + chosen.join("、")
                : "";
            })
            .filter(Boolean)
            .join("\n")
        : "";
      return { title: header(), body };
    }
    default: {
      const nameOrTitle = label || title || name;
      return {
        title: formatToolCallWithArgs(nameOrTitle, input, false),
        expandedTitle: formatToolCallWithArgs(nameOrTitle, input, true),
        body: json(result),
      };
    }
  }
}
