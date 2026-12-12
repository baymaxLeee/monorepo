import { PromptInput, type PromptInputProps, type PromptInputRef } from "@repo/ai-elements/prompt-input";
import type { Ref } from "react";

import { AgentTreeConnectionIssue, useAgentTreeApprovals } from "./AgentTreeView";
import { ChatActivePlan } from "./ChatActivePlan";
import type { ActiveTodoList } from "./ChatPlanState";

export function ChatPrompt({
  ref,
  activePlan,
  ...props
}: Omit<PromptInputProps, "headerRender"> & { ref?: Ref<PromptInputRef>; activePlan?: ActiveTodoList | null }) {
  const approvals = useAgentTreeApprovals();
  return (
    <footer className="relative z-10 mx-auto w-full max-w-3xl shrink-0 space-y-2 bg-gradient-to-t from-background from-70% to-transparent px-4 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))]">
      <AgentTreeConnectionIssue />
      {approvals}
      <PromptInput
        ref={ref}
        {...props}
        headerRender={!approvals && activePlan ? () => <ChatActivePlan plan={activePlan} /> : undefined}
      />
    </footer>
  );
}
