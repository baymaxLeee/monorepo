// Copyright 2026 Vercel, Inc. and contributors. Apache-2.0, see NOTICE.
// Copyright 2025 OpenAI. Apache-2.0, see NOTICE.
// Adapted turn_details.rs to UIMessage steps, independent virtual rows and approvals.
import { getToolName, isToolUIPart } from "ai/ui";

import type { ChatUIMessage } from "../lib/chat-message";
import { isClientTool, toolUiKind } from "../lib/conversation-messages";
import { parseToolOutcome } from "../lib/tool-outcome";
import { hasSourceTarget, readMCPAppView, terminalResult, toolTitle, toolIcon } from "../lib/tool-presentation";

type Part = ChatUIMessage["parts"][number];
type ToolPart = Extract<Part, { toolCallId: string }>;

type Disclosure = {
  id: string;
  label: string;
  defaultOpen: boolean;
  issue?: string;
  interaction?: string;
};

type ActivityGroup = Disclosure & {
  kind: "tools";
  children: readonly number[];
  icon: ReturnType<typeof toolIcon>;
  state: ToolPart["state"];
  detail?: string;
  expandable: boolean;
};

type Turn = Disclosure & { kind: "turn"; whenCollapsed: readonly number[] };
type MessageLayout = {
  turn?: Turn;
  blocks: (number | ActivityGroup)[];
  nested: Set<number>;
};
export type ToolGroupBlock = (Turn | ActivityGroup) & { open: boolean };
export type DisplayBlock = number | ToolGroupBlock;

export function needsAnswer(part: ToolPart) {
  return (
    part.state === "approval-requested" ||
    (part.state === "input-available" &&
      toolUiKind(part) === "ask-user" &&
      isClientTool(part) &&
      !part.providerExecuted)
  );
}

export function hasToolDetails(part: ToolPart) {
  return (
    needsAnswer(part) ||
    !!part.approval ||
    part.input !== undefined ||
    part.output !== undefined ||
    !!part.errorText?.trim() ||
    ("rawInput" in part && part.rawInput !== undefined)
  );
}

export function toolStatus(part: ToolPart): ToolPart["state"] {
  if (part.state !== "output-available") return part.state;
  const outcome = parseToolOutcome(part.output);
  if (outcome?.ok === false) return "output-error";
  if (part.preliminary || outcome?.status === "running") return "input-available";
  if (toolUiKind(part) === "terminal") {
    const { exitCode } = terminalResult(part.output);
    if (exitCode !== undefined && exitCode !== 0) return "output-error";
  }
  return "output-available";
}

// A shared action can take a count. A mixed group names one real target,
// never attributing all calls to the last command.
function summarizeToolGroup(parts: readonly ToolPart[], active?: ToolPart) {
  const last = parts.at(-1)!;
  const count = parts.length;
  const sameTool = parts.every((part) => getToolName(part) === getToolName(last));
  if (sameTool && getToolName(last) === "read_file") {
    const paths = new Set<string>();
    for (const { input } of parts) {
      if (input && typeof input === "object" && "path" in input && typeof input.path === "string")
        paths.add(input.path);
    }
    const target = [...paths].slice(0, 2).join("、") + (paths.size > 2 ? "…" : "");
    return { icon: toolIcon(last), label: (target ? "读取 " + target : "读取文件") + " · " + count + " 次调用" };
  }
  const terminal = parts.every((part) => toolUiKind(part) === "terminal");
  const source = parts.find(hasSourceTarget);
  const focus = active ?? source ?? last;
  const icon = toolIcon(focus);
  const title = toolTitle(focus);
  if (terminal && last.title?.trim() && parts.every((part) => part.title === last.title))
    return { icon, label: title + " · " + count + " 条命令" };
  if (sameTool && !terminal && parts.every((part) => toolTitle(part) === title))
    return { icon, label: title + " · " + count + " 次调用" };
  if (terminal && !active && !source) return { icon, label: "执行 " + count + " 条命令" };
  if (sameTool && !terminal && getToolName(last).startsWith("read_"))
    return { icon, label: "读取文件 · " + count + " 次调用" };
  return { icon, label: title + " · " + count + " 项操作" };
}

function getToolGroupStatus(parts: readonly ToolPart[]) {
  const statuses = parts.map(toolStatus);
  const failures = statuses.filter((status) => status === "output-error").length;
  const denied = statuses.filter((status) => status === "output-denied").length;
  const failure = parts[statuses.indexOf("output-error")];
  const exit =
    failures === 1 && failure && toolUiKind(failure) === "terminal"
      ? terminalResult(failure.output).exitCode
      : undefined;
  const issue = [
    failures && failures + " 项失败" + (exit ? "（退出码 " + exit + "）" : ""),
    denied && denied + " 项已拒绝",
  ]
    .filter(Boolean)
    .join(" · ");
  const waiting = parts.findLast(needsAnswer);
  const interaction = waiting?.approval?.id ?? waiting?.toolCallId;
  const running = parts.filter((_, index) => !statuses[index]!.startsWith("output-"));
  const state: ToolPart["state"] = waiting
    ? "approval-requested"
    : running.length
      ? "input-available"
      : failures
        ? "output-error"
        : denied
          ? "output-denied"
          : "output-available";
  const detail = waiting ? "等待你处理" : running.length ? running.length + " 项执行中" : undefined;
  return { state, issue, detail, interaction, active: waiting ?? running.at(-1) };
}

function isAction(part: Part): part is ToolPart {
  return (
    isToolUIPart(part) &&
    !readMCPAppView(part) &&
    !(toolUiKind(part) === "subagent" && getToolName(part) === "spawn_agent")
  );
}

// Find commentary from the native step boundary and its subsequent call.
// Standalone answers and content with references always remain in the transcript.
function progressText(message: ChatUIMessage, visible: readonly (Part | null)[]) {
  const progress = new Set<number>();
  let prefix: number[] | undefined;
  visible.forEach((part, index) => {
    if (message.parts[index]?.type === "step-start") prefix = [];
    if (!prefix || !part) return;
    if (part.type === "text" && !part.citations?.length && !part.text.includes("](")) {
      prefix.push(index);
      return;
    }
    if (isAction(part)) for (const item of prefix) progress.add(item);
    prefix = undefined;
  });
  return progress;
}

export function projectToolGroups(message: ChatUIMessage, visible: readonly (Part | null)[]): MessageLayout {
  const blocks: MessageLayout["blocks"] = [];
  const nested = new Set<number>();
  if (message.role !== "assistant") {
    visible.forEach((part, index) => {
      if (part) blocks.push(index);
    });
    return { blocks, nested };
  }

  const progress = progressText(message, visible);
  const calls: ToolPart[] = [];
  const whenCollapsed: number[] = [];
  let pending: number[] = [];
  let answerFollows = false;

  function flushTools() {
    if (pending.length === 1) blocks.push(pending[0]!);
    else if (pending.length) {
      const parts = calls.slice(-pending.length);
      const { active, ...status } = getToolGroupStatus(parts);
      for (const index of pending) nested.add(index);
      blocks.push({
        kind: "tools",
        id: JSON.stringify(["tools", message.id, parts[0]!.toolCallId]),
        children: pending,
        ...summarizeToolGroup(parts, active),
        expandable: parts.some(hasToolDetails),
        defaultOpen: !!status.interaction,
        ...status,
      });
    }
    pending = [];
  }

  visible.forEach((part, index) => {
    if (!part) return;
    if (isAction(part)) {
      calls.push(part);
      pending.push(index);
      answerFollows = false;
      return;
    }
    flushTools();
    blocks.push(index);
    // Keep independent prose, steering and interactive content in place.
    if (!progress.has(index)) {
      whenCollapsed.push(index);
      if (part.type === "text" && part.text.trim()) answerFollows = true;
    }
  });
  flushTools();

  // Only the entire assistant turn owns a clock and a disclosure choice.
  const finished = message.metadata?.status === "completed" && answerFollows;
  if (progress.size > 0 && (calls.length > 1 || finished)) {
    const { interaction, issue } = getToolGroupStatus(calls);
    const turn: Turn = {
      kind: "turn",
      id: JSON.stringify(["turn", message.id]),
      whenCollapsed,
      label: message.metadata?.status === "streaming" ? "处理中" : "查看处理过程",
      defaultOpen: !finished || !!interaction,
      interaction,
      issue,
    };
    return { turn, blocks, nested };
  }
  return { blocks, nested };
}

export function disclosureKey(group: Disclosure) {
  return group.interaction ? group.id + ":" + group.interaction : group.id;
}

// Only the top level can own a turn. Neither steering nor a spawned task
// can introduce a second overview into this message.
export function displayBlocks({ turn, blocks }: MessageLayout, choices?: ReadonlyMap<string, boolean>) {
  const rows: DisplayBlock[] = [];
  function add(group: Turn | ActivityGroup) {
    const open =
      (group.kind === "turn" || group.expandable) && (choices?.get(disclosureKey(group)) ?? group.defaultOpen);
    rows.push({ ...group, open });
    return open;
  }
  if (turn && !add(turn)) return rows.concat(turn.whenCollapsed);
  for (const block of blocks) {
    if (typeof block === "number") rows.push(block);
    else if (add(block)) for (const index of block.children) rows.push(index);
  }
  return rows;
}
