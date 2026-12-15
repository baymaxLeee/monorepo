import type { PromptInputProps, PromptInputRef } from "@repo/ai-elements/prompt-input";
import type { Ref } from "react";

import { AgentTreeConnectionIssue, useAgentTreeApprovals } from "./AgentTreeView";
import { ChatActivePlan } from "./ChatActivePlan";
import type { ActiveTodoList } from "./ChatPlanState";
import { ChatPromptInput } from "./ChatPromptInput";

export function ChatPrompt({
  ref,
  activePlan,
  ...props
}: Omit<PromptInputProps, "headerRender"> & { ref?: Ref<PromptInputRef>; activePlan?: ActiveTodoList | null }) {
  const approvals = useAgentTreeApprovals();
  return (
    <ChatPromptInput
      ref={ref}
      {...props}
      headerRender={!approvals && activePlan ? () => <ChatActivePlan plan={activePlan} /> : undefined}
    >
      <AgentTreeConnectionIssue />
      {approvals}
    </ChatPromptInput>
  );
}
