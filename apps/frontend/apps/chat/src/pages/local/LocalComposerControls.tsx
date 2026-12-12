import { ContextUsage } from "@repo/ai-elements";
import { ChatComposerControls, ExecutionPolicy } from "@repo/ai-elements/conversation";
import { useChatModels } from "@repo/ai-elements/conversation/hooks/useChatModels";
import type { LocalSessionSnapshot } from "@repo/runtime/desktop";

type LocalComposerState = Pick<
  LocalSessionSnapshot,
  "providerId" | "reasoningEffort" | "authorizationMode" | "status" | "contextUsage"
>;

export function LocalComposerStartControls({
  state,
  busy,
  onAuthorizationModeChange,
}: {
  state: LocalComposerState;
  busy: boolean;
  onAuthorizationModeChange: (authorizationMode: LocalSessionSnapshot["authorizationMode"]) => void;
}) {
  return (
    <>
      <ExecutionPolicy location="local" value={state.authorizationMode} onChange={onAuthorizationModeChange} />
      <ContextUsage value={state.contextUsage} loading={busy} />
    </>
  );
}

export function LocalComposerEndControls({
  fallbackModel,
  state,
  onModelChange,
  onReasoningChange,
}: {
  fallbackModel: { id: string; model: string };
  state: LocalComposerState;
  onModelChange: (providerId: string) => void;
  onReasoningChange: (reasoningEffort: LocalSessionSnapshot["reasoningEffort"]) => void;
}) {
  const { models, onRetryModels } = useChatModels();
  return (
    <ChatComposerControls
      onRetryModels={onRetryModels}
      models={models.length > 0 ? models : [fallbackModel]}
      selectedModelId={state.providerId}
      onSelectModel={onModelChange}
      reasoningEffort={state.reasoningEffort}
      onReasoningEffortChange={onReasoningChange}
    />
  );
}
