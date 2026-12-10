import {
  Confirmation,
  ConfirmationAccepted,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRejected,
  ConfirmationRequest,
  ConfirmationTitle,
  Tool,
  ToolContent,
  ToolHeader,
  ToolJsonBlock,
} from "@repo/ai-elements";
import { Skeleton } from "@repo/design-system";
import { getToolName, type UIMessage } from "ai";
import type { ReactNode } from "react";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
  InteractionResponsePresentationState,
} from "../hooks/useInteractionResponseController";
import { parseAskUserInput } from "../lib/ask-user";
import { isClientTool, toolUiKind } from "../lib/conversation-messages";
import { parseToolOutcome } from "../lib/tool-outcome";
import { AskUserAnsweredCard } from "./AskUserAnsweredCard";
import { AskUserToolCard } from "./AskUserToolCard";
import { ChatSearchResults, searchResultKind } from "./ChatSearchResults";
import { ChatSubagents } from "./ChatSubagents";
import { ChatTerminalTool } from "./ChatTerminalTool";
import { MCPAppView, readMCPAppView } from "./MCPAppView";
import { useToolDisclosure } from "./useToolDisclosure";

export function ChatToolPart({
  part,
  conversationId,
  delegatedParentSessionId,
  interactionBindings = [],
  interactionResponseState = "idle",
  interactionController,
}: {
  part: Extract<UIMessage["parts"][number], { toolCallId: string }>;
  conversationId?: string;
  delegatedParentSessionId?: string;
  interactionBindings?: readonly InteractionPresentationBinding[];
  interactionResponseState?: InteractionResponsePresentationState;
  interactionController?: InteractionResponseController;
}) {
  const toolName = getToolName(part);
  const interactionBinding = interactionBindings.length === 1 ? interactionBindings[0] : undefined;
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
          {responseSettled ? null : <ToolJsonBlock value={input} />}
          {responseSettled ? null : part.approval.isAutomatic ? (
            <div className="text-xs text-muted-foreground">正在检查工具授权策略…</div>
          ) : !interactionBinding ||
            interactionBinding.interactionId !== part.approval.id ||
            !interactionController ||
            !interactionBinding.approvalOptions ||
            !interactionController.canSubmit(interactionBinding) ? (
            <div className="text-xs text-muted-foreground">当前客户端不能处理此工具授权。</div>
          ) : (
            <Confirmation approval={part.approval} state={part.state}>
              <ConfirmationRequest>
                <ConfirmationTitle>此工具需要你的授权后才能继续执行。</ConfirmationTitle>
                {part.approval.requestReason && (
                  <p className="text-sm text-muted-foreground">{part.approval.requestReason}</p>
                )}
                <ConfirmationActions>
                  <ConfirmationAction
                    variant="outline"
                    onClick={() =>
                      void interactionController.submit(interactionBinding, {
                        optionId: interactionBinding.approvalOptions!.declineOptionId,
                      })
                    }
                  >
                    拒绝
                  </ConfirmationAction>
                  <ConfirmationAction
                    onClick={() =>
                      void interactionController.submit(interactionBinding, {
                        optionId: interactionBinding.approvalOptions!.acceptOptionId,
                      })
                    }
                  >
                    {toolName === "request_permissions" ? "允许本轮" : "允许"}
                  </ConfirmationAction>
                  {toolName === "request_permissions" && (
                    <ConfirmationAction
                      variant="outline"
                      onClick={() =>
                        void interactionController.submit(interactionBinding, {
                          optionId: interactionBinding.approvalOptions!.acceptOptionId,
                          data: { scope: "session" },
                        })
                      }
                    >
                      允许本会话
                    </ConfirmationAction>
                  )}
                  {toolName !== "request_permissions" && interactionBinding.approvalOptions.sessionOptionId && (
                    <ConfirmationAction
                      variant="outline"
                      onClick={() =>
                        void interactionController.submit(interactionBinding, {
                          optionId: interactionBinding.approvalOptions!.sessionOptionId,
                        })
                      }
                    >
                      允许本会话
                    </ConfirmationAction>
                  )}
                </ConfirmationActions>
              </ConfirmationRequest>
            </Confirmation>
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
          <Confirmation approval={part.approval} state={part.state}>
            <ConfirmationAccepted>
              <ConfirmationTitle>工具调用已授权。</ConfirmationTitle>
            </ConfirmationAccepted>
            <ConfirmationRejected>
              <ConfirmationTitle>
                {part.approval?.isAutomatic ? "工具调用被自动拒绝。" : "工具调用已被拒绝。"}
              </ConfirmationTitle>
              {part.approval?.reason && <p className="text-sm text-muted-foreground">{part.approval.reason}</p>}
            </ConfirmationRejected>
          </Confirmation>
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
        conversationId={conversationId}
        delegatedParentSessionId={delegatedParentSessionId}
        interactionBindings={interactionBindings}
        interactionController={interactionController}
        part={part}
      />
    );
  }

  const app = readMCPAppView(part);
  const outputErrorReason = parseToolOutputError(output);
  const askUserInput =
    kind === "ask-user" && toolName === "ask_user" && !part.providerExecuted && isClientTool(part)
      ? parseAskUserInput(input)
      : null;
  const hasError = part.state === "output-error" || outputErrorReason != null;
  return (
    <>
      {app && <MCPAppView key={part.toolCallId} view={app} />}
      <ChatToolDisclosure part={part} settled={askUserInput !== null && interactionResponseState !== "idle"}>
        <ToolHeader
          title={part.title}
          statusLabel={
            askUserInput && part.state === "input-available"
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
          {kind === "ask-user" ? null : (
            <>
              {askUserInput == null && input !== undefined ? <ToolJsonBlock value={input} /> : null}
              {askUserInput == null && input === undefined && rawInput !== undefined ? (
                <ToolJsonBlock value={{ rawInput }} />
              ) : null}
              {askUserInput == null && output !== undefined ? (
                <ToolJsonBlock value={app ? app.resultFields : output} />
              ) : null}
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

function toolSettled(part: ChatToolPartValue) {
  return (
    part.state === "output-error" ||
    part.state === "output-denied" ||
    (part.state === "output-available" && !part.preliminary)
  );
}

function parseToolOutputError(output: unknown): string | null {
  const outcome = parseToolOutcome(output);
  return outcome && outcome.ok === false ? outcome.error.message : null;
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
