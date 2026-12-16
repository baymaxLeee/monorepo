import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
  ToolJsonBlock,
} from "@repo/ai-elements";
import {
  Button,
  ButtonGroup,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Kbd,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@repo/design-system";
import {
  ChevronDownIcon,
  CornerDownLeftIcon,
  GlobeIcon,
  InfoIcon,
  ShieldCheckIcon,
  SquareTerminalIcon,
} from "lucide-react";
import { useState } from "react";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
  InteractionResponseValue,
} from "../hooks/useInteractionResponseController";

export function isExecutionRequest(binding: InteractionPresentationBinding) {
  return binding.status === "open" && binding.request.kind !== "question" && binding.request.kind !== "client-result";
}

// Show argv boundaries even when an argument contains spaces or shell punctuation.
function displayCommandPrefix(argv: readonly string[]) {
  return argv
    .map((arg) => (/^[a-zA-Z0-9_@%+=:,./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'"))
    .join(" ");
}

const approvalLabels: Partial<Record<InteractionPresentationBinding["request"]["kind"], string>> = {
  "network-approval": "网络访问",
  "permission-grant": "权限",
  "sign-in": "登录",
  budget: "预算",
};

interface ApprovalChoice {
  label: string;
  value: InteractionResponseValue;
  description?: string;
}

function approvalChoices(binding: InteractionPresentationBinding, source: string): ApprovalChoice[] {
  const { approvalOptions: approval, request } = binding;
  if (!approval) {
    const options = [...(request.options ?? [])];
    const preferred =
      options.find((option) => option.id === request.initialOptionId) ??
      options.find((option) => option.style === "primary");
    return (preferred ? [preferred, ...options.filter((option) => option !== preferred)] : options).map((option) => ({
      ...option,
      value: { optionId: option.id },
    }));
  }
  const permission = request.kind === "permission-grant";
  const network = request.kind === "network-approval";
  const choices: ApprovalChoice[] = [
    {
      label: permission ? "允许本轮" : network ? "允许连接一次" : "允许一次",
      value: { optionId: approval.acceptOptionId },
    },
  ];
  if (permission || approval.sessionOptionId) {
    choices.push({
      label: network ? "本会话允许此地址" : "允许本会话",
      value: permission
        ? { optionId: approval.acceptOptionId, data: { scope: "session" } }
        : { optionId: approval.sessionOptionId },
      description: network ? `允许 ${source} 在本会话中连接此地址。` : `仅在 ${source} 的当前会话中生效。`,
    });
  }
  const prefix = request.proposedExecPolicyAmendment?.command;
  const rule = request.options?.find((option) => option.id === "approve-execpolicy-amendment");
  if (rule && prefix?.length)
    choices.push({
      label: rule.label,
      value: { optionId: rule.id },
      description: `允许当前对话中的所有 Agent 使用以 ${displayCommandPrefix(prefix)} 开头的命令`,
    });
  return choices;
}

function ApprovalActions({
  choices,
  declineOptionId,
  disabled,
  choose,
}: {
  choices: readonly ApprovalChoice[];
  declineOptionId?: string;
  disabled: boolean;
  choose(value: InteractionResponseValue): void;
}) {
  const primary = choices[0];
  if (!primary && !declineOptionId) return null;
  return (
    <ConfirmationActions className="w-full flex-wrap justify-end gap-2">
      {declineOptionId && (
        <ConfirmationAction
          variant="outline"
          className="h-7 rounded-full px-2.5"
          disabled={disabled}
          onClick={() => choose({ optionId: declineOptionId })}
        >
          拒绝{" "}
          <Kbd aria-hidden className="h-4 rounded-full px-1.5">
            Esc
          </Kbd>
        </ConfirmationAction>
      )}
      {primary && (
        <ButtonGroup aria-label="批准选项" className="[&>[data-slot]:not(:has(~[data-slot]))]:rounded-r-full!">
          <ConfirmationAction
            disabled={disabled}
            className="h-7 rounded-l-full px-2.5"
            onClick={() => choose(primary.value)}
          >
            {primary.label}
            <Kbd aria-hidden className="h-4 rounded-full bg-primary-foreground/15 text-primary-foreground">
              <CornerDownLeftIcon />
            </Kbd>
          </ConfirmationAction>
          {choices.length > 1 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button type="button" size="icon-sm" />}
                className="h-7 w-6 rounded-r-full bg-primary/90 pointer-coarse:size-11"
                aria-label="更多批准选项"
                disabled={disabled}
              >
                <ChevronDownIcon className="size-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                data-agent-hidden
                align="end"
                side="top"
                className="w-auto min-w-40 max-w-[min(19rem,90vw)] rounded-2xl"
              >
                {choices.map(({ label, description, value }) => {
                  const key = JSON.stringify(value);
                  const itemProps = { className: "rounded-xl", disabled, onClick: () => choose(value) };
                  if (!description)
                    return (
                      <DropdownMenuItem key={key} {...itemProps}>
                        {label}
                      </DropdownMenuItem>
                    );
                  return (
                    <Tooltip key={key}>
                      <TooltipTrigger
                        render={<DropdownMenuItem {...itemProps} />}
                        aria-label={label}
                        aria-description={description}
                      >
                        <span className="flex flex-1 flex-col">
                          {label}
                          <span className="hidden text-xs text-muted-foreground pointer-coarse:block wrap-anywhere">
                            {description}
                          </span>
                        </span>
                        <InfoIcon aria-hidden className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipContent
                        data-agent-hidden
                        side="left"
                        className="max-w-[min(20rem,90vw)] rounded-xl text-center text-sm whitespace-pre-wrap wrap-anywhere shadow-lg"
                      >
                        {description}
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </ButtonGroup>
      )}
    </ConfirmationActions>
  );
}

/** Approval is a source-bound request, independent of the tool's transcript card. */
export function SessionApproval({
  binding,
  controller,
  source,
  waitingCount = 0,
  input,
  toolName,
}: {
  binding: InteractionPresentationBinding;
  controller: InteractionResponseController;
  source: string;
  waitingCount?: number;
  input?: unknown;
  toolName?: string;
}) {
  const [error, setError] = useState<string>();
  const [text, setText] = useState("");
  const state = controller.responseStateFor(binding.assistantMessageId, binding.toolCallId, binding);
  if (!isExecutionRequest(binding) || state === "accepted") return null;
  const request = binding.request;
  const disabled = !controller.canSubmit(binding) || state === "submitting";
  const submit = async (value: InteractionResponseValue) => {
    setError(undefined);
    try {
      if (!(await controller.submit(binding, value))) setError("此请求已更新，请核对当前审批。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "审批提交失败，请重试。");
    }
  };
  const approval = binding.approvalOptions;
  const networkAccess = request.kind === "network-approval";
  const choices = approvalChoices(binding, source);
  const freeformOnly = request.allowFreeform && choices.length === 0;
  if (freeformOnly) choices.push({ label: "提交", value: {} });
  const command =
    toolName === "bash" && input && typeof input === "object" && "command" in input && typeof input.command === "string"
      ? input.command
      : undefined;
  const terminal = (toolName === "bash" || !!request.proposedExecPolicyAmendment) && request.kind === "approval";
  const category = terminal ? "终端" : (approvalLabels[request.kind] ?? "工具");
  const Icon = networkAccess ? GlobeIcon : category === "终端" ? SquareTerminalIcon : ShieldCheckIcon;
  const choose = (value: InteractionResponseValue) => void submit({ ...value, ...(text ? { text } : {}) });
  const actionDisabled = disabled || (!!freeformOnly && !text.trim());
  return (
    <Confirmation
      role="group"
      aria-label={`${source} ${category === "终端" ? "命令" : category}审批`}
      tabIndex={0}
      onKeyDown={(event) => {
        if (
          actionDisabled ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.repeat ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        if (event.key === "Enter" && event.target === event.currentTarget && choices[0]) {
          event.preventDefault();
          choose(choices[0].value);
        } else if (event.key === "Escape" && approval && !(event.target instanceof HTMLTextAreaElement)) {
          event.preventDefault();
          event.stopPropagation();
          choose({ optionId: approval.declineOptionId });
        }
      }}
      approval={{ id: binding.interactionId }}
      state="approval-requested"
      className="flex-nowrap items-stretch gap-3 rounded-[20px] bg-background p-4"
    >
      <ConfirmationRequest>
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <Icon className="size-4 shrink-0" aria-hidden />
          <span>{category}</span>
          <span className="truncate">{source}</span>
          {waitingCount > 0 && <span className="ml-auto shrink-0">另有 {waitingCount} 项待审批</span>}
        </div>
        <div className="flex max-h-[36dvh] min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain">
          {request.title && <ConfirmationTitle>{request.title}</ConfirmationTitle>}
          <p className="whitespace-pre-wrap wrap-anywhere text-sm font-semibold">{request.prompt}</p>
          {command && !networkAccess && (
            <pre className="whitespace-pre-wrap wrap-anywhere px-1 py-1.5 font-mono text-sm text-muted-foreground">
              <code>{command}</code>
            </pre>
          )}
          {input !== undefined &&
            (networkAccess ||
              !command ||
              Object.keys(input as object).some(
                (key) =>
                  ![
                    "command",
                    "justification",
                    "prefix_rule",
                    "sandbox_permissions",
                    "yield_time_ms",
                    "max_output_tokens",
                  ].includes(key),
              )) && (
              <details open={toolName === "act" || undefined} className="w-full text-xs">
                <summary className="cursor-pointer">{networkAccess ? "发起连接的操作" : "操作详情"}</summary>
                <ToolJsonBlock value={input} />
              </details>
            )}
          {request.signIn?.instructions && <p className="text-sm">{request.signIn.instructions}</p>}
          {request.signIn?.userCode && <code>{request.signIn.userCode}</code>}
          {(request.link?.url ?? request.signIn?.url) && (
            <a
              href={request.link?.url ?? request.signIn?.url}
              target="_blank"
              rel="noreferrer"
              className="text-sm underline"
            >
              {request.link?.label ?? "打开授权页面"}
            </a>
          )}
          {request.allowFreeform && (
            <Textarea
              aria-label="审批补充说明"
              value={text}
              onChange={(event) => setText(event.target.value)}
              disabled={disabled}
            />
          )}
        </div>
        <ApprovalActions
          choices={choices}
          declineOptionId={approval?.declineOptionId}
          disabled={actionDisabled}
          choose={choose}
        />
        {state === "submitting" && (
          <p role="status" className="text-sm text-muted-foreground">
            提交中…
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </ConfirmationRequest>
    </Confirmation>
  );
}
