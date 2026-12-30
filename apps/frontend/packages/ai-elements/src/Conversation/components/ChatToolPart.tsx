import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "@repo/ai-elements";
import { Skeleton } from "@repo/design-system";
import { getToolName, type UIMessage } from "ai/ui";
import { z } from "zod";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
  InteractionResponsePresentationState,
} from "../hooks/useInteractionResponseController";
import { parseAskUserInput } from "../lib/ask-user";
import { isClientTool, toolSettled, toolUiKind } from "../lib/conversation-messages";
import { parseToolOutcome } from "../lib/tool-outcome";
import { searchResultKind, readMCPAppView, toolIcon, toolTitle } from "../lib/tool-presentation";
import { AskUserAnsweredCard } from "./AskUserAnsweredCard";
import { AskUserToolCard } from "./AskUserToolCard";
import type { MessageFileHost } from "./ChatFileLink";
import { ChatSearchResults } from "./ChatSearchResults";
import { ChatSubagents } from "./ChatSubagents";
import { ChatTerminalTool } from "./ChatTerminalTool";
import { MCPAppView } from "./MCPAppView";
import { MCPToolProgress, readMCPProgress } from "./MCPToolProgress";
import { hasToolDetails, needsAnswer, toolStatus } from "./tool-groups";

const stepProgress = z.object({
  progress: z.number().int().nonnegative(),
  message: z.string().min(1).max(48),
});

export function ChatToolPart({
  nested,
  part,
  conversationId,
  delegatedParentSessionId,
  fileHost,
  interactionBindings = [],
  interactionResponseState = "idle",
  interactionController,
}: {
  nested?: boolean;
  part: Extract<UIMessage["parts"][number], { toolCallId: string }>;
  conversationId?: string;
  delegatedParentSessionId?: string;
  fileHost?: MessageFileHost;
  interactionBindings?: readonly InteractionPresentationBinding[];
  interactionResponseState?: InteractionResponsePresentationState;
  interactionController?: InteractionResponseController;
}) {
  const toolName = getToolName(part);
  const kind = toolUiKind(part);
  const { input, output } = part;
  const rawInput = "rawInput" in part ? compactRawInput(part.rawInput) : undefined;
  const errorText = userFacingToolError(part.errorText);
  const displayInput =
    toolName === "workflow" && input && typeof input === "object" && "js" in input && typeof input.js === "string"
      ? input.js
      : input;

  if (part.state === "approval-requested") {
    const responseSettled = interactionResponseState !== "idle";
    return (
      <Tool
        nested={nested}
        defaultOpen={!responseSettled}
        key={part.approval.id + (responseSettled ? ":settled" : ":open")}
      >
        <ToolHeader
          nested={nested}
          type={part.type}
          title={toolTitle(part)}
          toolName={part.type === "dynamic-tool" ? toolName : undefined}
          disabled={responseSettled}
          statusLabel={
            interactionResponseState === "submitting"
              ? "提交中"
              : interactionResponseState === "accepted"
                ? "已处理"
                : undefined
          }
          state={part.state}
        />
        <ToolContent>
          {!responseSettled && (
            <p className="text-xs text-muted-foreground">
              {part.approval.isAutomatic ? "正在检查工具授权策略…" : "等待你在主会话中审批。"}
            </p>
          )}
        </ToolContent>
      </Tool>
    );
  }

  if (part.state === "approval-responded" || part.state === "output-denied") {
    return (
      <Tool nested={nested}>
        <ToolHeader
          nested={nested}
          type={part.type}
          title={toolTitle(part)}
          toolName={part.type === "dynamic-tool" ? toolName : undefined}
          state={part.state}
        />
        <ToolContent>
          {part.approval && (
            <p className="text-xs text-muted-foreground">
              {part.approval.approved
                ? "工具调用已授权。"
                : part.approval.isAutomatic
                  ? "工具调用被自动拒绝。"
                  : "工具调用已被拒绝。"}
            </p>
          )}
          {part.approval?.approved === false && part.approval.reason && (
            <p className="text-sm text-muted-foreground">{part.approval.reason}</p>
          )}
        </ToolContent>
      </Tool>
    );
  }

  const searchKind = searchResultKind(part.toolMetadata?.agent);
  if (searchKind) return <ChatSearchResults nested={nested} part={part} kind={searchKind} />;

  if (kind === "terminal") {
    return (
      <ChatTerminalTool
        toolName={toolName}
        title={part.title}
        nested={nested}
        state={part.state}
        input={input}
        output={output}
        errorText={errorText}
        running={!toolSettled(part)}
      />
    );
  }

  if (kind === "subagent") {
    return (
      <ChatSubagents
        nested={nested}
        errorText={errorText}
        fileHost={fileHost}
        conversationId={conversationId}
        delegatedParentSessionId={delegatedParentSessionId}
        part={part}
      />
    );
  }

  const app = readMCPAppView(part);
  const outcome = parseToolOutcome(output);
  const progress = readMCPProgress(part, outcome);
  const step =
    (toolName === "workflow" || toolName === "desktop__sequence") &&
    part.state === "output-available" &&
    part.preliminary &&
    outcome?.status === "running"
      ? stepProgress.safeParse(outcome.progress).data
      : undefined;
  const outputErrorReason = outcome?.ok === false ? outcome.error.message : null;
  const askUserInput =
    kind === "ask-user" && toolName === "ask_user" && !part.providerExecuted && isClientTool(part)
      ? parseAskUserInput(input)
      : null;
  const interactionBinding = interactionBindings.length === 1 ? interactionBindings[0] : undefined;
  const pendingAnswer = needsAnswer(part);
  const awaiting = pendingAnswer && interactionResponseState === "idle";
  const hasError = part.state === "output-error" || outputErrorReason !== null;
  return (
    <>
      {app && <MCPAppView key={part.toolCallId} view={app} />}
      <Tool nested={nested} defaultOpen={awaiting} key={awaiting ? "awaiting" : "call"}>
        <ToolHeader
          nested={nested}
          icon={toolIcon(part)}
          title={toolTitle(part)}
          statusLabel={
            step
              ? step.message
              : outcome?.status === "partial" && part.state === "output-available" && !part.preliminary
                ? "部分成功"
                : askUserInput && part.state === "input-available"
                  ? interactionResponseState === "submitting"
                    ? "提交中"
                    : interactionResponseState === "accepted"
                      ? "已回答"
                      : "等待回答"
                  : undefined
          }
          disabled={!hasToolDetails(part) || (pendingAnswer && !awaiting)}
          type={part.type}
          toolName={part.type === "dynamic-tool" ? toolName : undefined}
          state={toolStatus(part)}
        />
        {step ? (
          <div role="status" className="ml-6 text-compact text-muted-foreground tabular-nums">
            第 {step.progress + 1} 步
          </div>
        ) : (
          progress && <MCPToolProgress {...progress} />
        )}
        <ToolContent>
          {awaiting &&
            askUserInput &&
            (!interactionBinding ? (
              <AskUserBindingSkeleton />
            ) : interactionController?.canSubmit(interactionBinding) ? (
              <AskUserToolCard
                input={askUserInput}
                onSubmit={(answer) => void interactionController.submit(interactionBinding, { data: answer })}
              />
            ) : (
              <p className="text-sm text-muted-foreground">当前客户端缺少此问题的有效响应绑定。</p>
            ))}
          {part.state === "output-available" && askUserInput && (
            <AskUserAnsweredCard input={askUserInput} output={output} />
          )}
          {kind === "ask-user" && !hasError ? null : (
            <>
              <ToolInput input={displayInput ?? (rawInput === undefined ? undefined : { rawInput })} />
              <ToolOutput
                output={
                  step || progress || (hasError && outcome?.status !== "partial")
                    ? undefined
                    : app
                      ? app.resultFields
                      : output
                }
                errorText={
                  hasError ? errorText?.trim() || outputErrorReason || "工具调用失败，未返回错误详情。" : undefined
                }
              />
            </>
          )}
        </ToolContent>
      </Tool>
    </>
  );
}

function AskUserBindingSkeleton() {
  return (
    <div role="status" aria-label="正在加载问题" className="max-w-2xl space-y-3 rounded-xl border bg-card p-3 sm:p-4">
      <div className="space-y-2.5">
        <Skeleton className="h-3 w-16" />
        <Skeleton className="h-5 w-3/5" />
      </div>
      <div className="space-y-1">
        <Skeleton className="h-12 w-full rounded-lg" />
        <Skeleton className="h-12 w-full rounded-lg" />
      </div>
      <Skeleton className="h-9 w-full rounded-md" />
      <div className="flex justify-end">
        <Skeleton className="h-8 w-16 rounded-md" />
      </div>
    </div>
  );
}

function userFacingToolError(errorText: string | undefined) {
  if (!errorText) return undefined;
  if (/AI_TypeValidationError|Invalid input for tool|Type validation failed/iu.test(errorText)) {
    return "工具参数不符合约定，已阻止执行；模型会收到校验结果并可重新提交。";
  }
  return errorText;
}

function compactRawInput(rawInput: unknown) {
  if (typeof rawInput !== "string") {
    return rawInput;
  }
  const contentMatch = rawInput.match(/"content"\s*:\s*"([\s\S]*)/);
  if (!contentMatch?.[1]) {
    return rawInput;
  }
  return rawInput.replace(
    /"content"\s*:\s*"[\s\S]*/m,
    `"content":"[redacted malformed artifact content: ${contentMatch[1].length} chars]"`,
  );
}
