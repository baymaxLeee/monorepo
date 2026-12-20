import { Tool, ToolContent, ToolHeader, ToolJsonBlock } from "@repo/ai-elements";
import { Skeleton } from "@repo/design-system";
import { getToolName, type UIMessage } from "ai";
import type { ReactNode } from "react";
import { z } from "zod";

import { FileTag } from "../../FileTag";
import type {
  InteractionPresentationBinding,
  InteractionResponseController,
  InteractionResponsePresentationState,
} from "../hooks/useInteractionResponseController";
import { parseAskUserInput } from "../lib/ask-user";
import { isClientTool, toolSettled, toolUiKind } from "../lib/conversation-messages";
import { parseToolOutcome } from "../lib/tool-outcome";
import { useChatStore } from "../store/useChatStore";
import { AskUserAnsweredCard } from "./AskUserAnsweredCard";
import { AskUserToolCard } from "./AskUserToolCard";
import type { MessageFileHost } from "./ChatFileTag";
import { ChatSearchResults, searchResultKind } from "./ChatSearchResults";
import { ChatSubagents } from "./ChatSubagents";
import { ChatTerminalTool } from "./ChatTerminalTool";
import { MCPAppView, readMCPAppView } from "./MCPAppView";
import { MCPToolProgress, readMCPProgress } from "./MCPToolProgress";
import { useToolDisclosure } from "./useToolDisclosure";

const stepProgress = z.object({
  progress: z.number().int().nonnegative(),
  message: z.string().min(1).max(48),
});

export function ChatToolPart({
  part,
  conversationId,
  delegatedParentSessionId,
  fileHost,
  interactionBindings = [],
  interactionResponseState = "idle",
  interactionController,
}: {
  part: Extract<UIMessage["parts"][number], { toolCallId: string }>;
  conversationId?: string;
  delegatedParentSessionId?: string;
  fileHost?: MessageFileHost;
  interactionBindings?: readonly InteractionPresentationBinding[];
  interactionResponseState?: InteractionResponsePresentationState;
  interactionController?: InteractionResponseController;
}) {
  const toolName = getToolName(part);
  const interactionBinding =
    part.state === "approval-requested"
      ? interactionBindings.find((binding) => binding.interactionId === part.approval.id)
      : interactionBindings.length === 1
        ? interactionBindings[0]
        : undefined;
  const kind = toolUiKind(part);
  const input = "input" in part ? part.input : undefined;
  const rawInput = "rawInput" in part ? compactRawInput(part.rawInput) : undefined;
  const output = "output" in part ? part.output : undefined;
  const errorText = userFacingToolError(
    "errorText" in part && typeof part.errorText === "string" ? part.errorText : undefined,
  );

  if (part.state === "approval-requested") {
    const responseSettled = interactionResponseState !== "idle";
    return (
      <ChatToolDisclosure part={part} settled={responseSettled}>
        <ToolHeader
          type={part.type}
          title={part.title}
          toolName={part.type === "dynamic-tool" ? toolName : undefined}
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
      </ChatToolDisclosure>
    );
  }

  if (part.state === "approval-responded" || part.state === "output-denied") {
    return (
      <ChatToolDisclosure part={part}>
        <ToolHeader
          type={part.type}
          title={part.title}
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
      </ChatToolDisclosure>
    );
  }

  const searchKind = searchResultKind(part.toolMetadata?.agent);
  if (searchKind) return <ChatSearchResults part={part} kind={searchKind} />;

  if (kind === "terminal") {
    return (
      <ChatTerminalTool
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
  const captureName =
    toolName === "desktop__screenshot" ? "桌面截图" : toolName === "browser__screenshot" ? "浏览器截图" : null;
  const capture =
    captureName &&
    part.state === "output-available" &&
    !part.preliminary &&
    outcome?.status === "completed" &&
    outcome.data &&
    typeof outcome.data === "object" &&
    "imageDataUrl" in outcome.data
      ? outcome.data.imageDataUrl
      : null;
  const image =
    typeof capture === "string" && /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+={0,2}$/u.test(capture)
      ? capture
      : null;
  const progress = readMCPProgress(part, outcome);
  const step =
    (toolName === "browser__code_mode" || toolName === "desktop__sequence") &&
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
  const hasError = part.state === "output-error" || outputErrorReason !== null;
  return (
    <>
      {image && captureName && conversationId && (
        <FileTag
          filename={captureName}
          displayPath={captureName}
          thumbnailUrl={image}
          onOpen={() =>
            useChatStore.getState().openImagePreview(conversationId, [{ inlineUrl: image, filename: captureName }], 0)
          }
        />
      )}
      {app && <MCPAppView key={part.toolCallId} view={app} />}
      <ChatToolDisclosure part={part} settled={askUserInput !== null && interactionResponseState !== "idle"}>
        <ToolHeader
          title={part.title}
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
          preliminary={!hasError && part.state === "output-available" && part.preliminary}
          type={part.type}
          toolName={part.type === "dynamic-tool" ? toolName : undefined}
          state={hasError ? "output-error" : part.state}
        />
        <ToolContent>
          {kind === "agent-ui" && part.state === "input-available" && (
            <p className="text-sm text-muted-foreground">
              等待发起操作的页面回传结果。若已刷新，请核对页面状态后停止本轮。
            </p>
          )}
          {part.state === "input-available" &&
          askUserInput &&
          interactionResponseState !== "idle" ? null : part.state === "input-available" &&
            askUserInput &&
            interactionBinding &&
            interactionController?.canSubmit(interactionBinding) ? (
            <AskUserToolCard
              input={askUserInput}
              onSubmit={(answer) => void interactionController.submit(interactionBinding, { data: answer })}
            />
          ) : part.state === "input-available" && askUserInput && !interactionBinding ? (
            <AskUserBindingSkeleton />
          ) : part.state === "input-available" && askUserInput ? (
            <p className="text-sm text-muted-foreground">当前客户端缺少此问题的有效响应绑定。</p>
          ) : null}
          {kind === "ask-user" && part.state === "output-available" && askUserInput ? (
            <AskUserAnsweredCard input={askUserInput} output={output} />
          ) : null}
          {hasError ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive">
              {errorText?.trim() || outputErrorReason || "工具调用失败，未返回错误详情。"}
            </div>
          ) : null}
          {step ? (
            <div role="status" className="text-compact text-muted-foreground tabular-nums">
              第 {step.progress + 1} 步 · {step.message}
            </div>
          ) : progress ? (
            <MCPToolProgress {...progress} />
          ) : kind === "ask-user" ? null : (
            <>
              {input !== undefined ? <ToolJsonBlock value={input} /> : null}
              {input === undefined && rawInput !== undefined ? <ToolJsonBlock value={{ rawInput }} /> : null}
              {output !== undefined && !image ? <ToolJsonBlock value={app ? app.resultFields : output} /> : null}
            </>
          )}
        </ToolContent>
      </ChatToolDisclosure>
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

type ChatToolPartValue = Extract<UIMessage["parts"][number], { toolCallId: string }>;

function ChatToolDisclosure({
  part,
  children,
  settled = false,
}: {
  part: ChatToolPartValue;
  children: ReactNode;
  settled?: boolean;
}) {
  const disclosure = useToolDisclosure(settled || toolSettled(part));
  return <Tool {...disclosure}>{children}</Tool>;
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
