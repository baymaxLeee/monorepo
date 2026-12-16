import {
  type PromptInputProps,
  type PromptInputRef,
  type PromptInputValue,
  type PromptSlashCommand,
} from "@repo/ai-elements/prompt-input";
import { Badge, toast } from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { XIcon } from "lucide-react";
import { memo, type RefObject, useState } from "react";

import { useChatModels } from "../hooks/useChatModels";
import type { ChatUIDataTypes } from "../lib/chat-message";
import { type ConversationFile, useConversationProduct } from "../lib/product";
import { uploadConversationFile } from "../lib/upload-conversation-file";
import { ChatComposerControls, type ReasoningEffort } from "./ChatComposerControls";
import { ChatContextUsage } from "./ChatContextUsage";
import type { ActiveTodoList } from "./ChatPlanState";
import { ChatPrompt } from "./ChatPrompt";
import { ExecutionPolicy, type AuthorizationMode } from "./ExecutionPolicy";

type ChatComposerProps = {
  id: string;
  promptRef: RefObject<PromptInputRef | null>;
  attachments: ConversationFile[];
  initialModelId: string | null;
  initialReasoningEffort: ReasoningEffort;
  onUpdateModelBinding: (id: string, effort: ReasoningEffort) => Promise<void>;
  initialAuthorizationMode: AuthorizationMode;
  onUpdateAuthorizationMode: (value: AuthorizationMode) => Promise<void>;
  settingsDisabled: boolean;
  busy: boolean;
  submitWhileLoading: PromptInputProps["submitWhileLoading"];
  activatedSkillName: string | null;
  setActivatedSkillName: (name: string | null) => void;
  traceRefreshKey: number;
  contextUsage: ChatUIDataTypes["context-usage"] | null;
  loadSkills: (signal: AbortSignal) => Promise<PromptSlashCommand[]>;
  onSubmit: (value: PromptInputValue) => Promise<void>;
  onStop: () => Promise<void>;
  activePlan?: ActiveTodoList | null;
};

function CloudAuthorization({
  initialAuthorizationMode,
  onUpdateAuthorizationMode,
  settingsDisabled,
}: Pick<ChatComposerProps, "initialAuthorizationMode" | "onUpdateAuthorizationMode" | "settingsDisabled">) {
  const [value, setValue] = useState(initialAuthorizationMode);
  const [saving, setSaving] = useState(false);
  return (
    <ExecutionPolicy
      location="cloud"
      value={value}
      onChange={(mode) => {
        setSaving(true);
        void onUpdateAuthorizationMode(mode)
          .then(() => setValue(mode))
          .catch(() => {})
          .finally(() => setSaving(false));
      }}
      disabled={settingsDisabled || saving}
    />
  );
}

function CloudModelControls({
  initialModelId,
  initialReasoningEffort,
  onUpdateModelBinding,
  settingsDisabled,
  ...choices
}: Pick<ChatComposerProps, "initialModelId" | "initialReasoningEffort" | "onUpdateModelBinding" | "settingsDisabled"> &
  ReturnType<typeof useChatModels>) {
  const [modelId, setModelId] = useState(initialModelId);
  const [effort, setEffort] = useState(initialReasoningEffort);
  const [saving, setSaving] = useState(false);
  async function update(providerId: string, reasoningEffort: ReasoningEffort) {
    setSaving(true);
    try {
      await onUpdateModelBinding(providerId, reasoningEffort);
      setModelId(providerId);
      setEffort(reasoningEffort);
    } catch {
      // The API transport reports the failed update.
    } finally {
      setSaving(false);
    }
  }
  return (
    <ChatComposerControls
      {...choices}
      selectedModelId={modelId}
      onSelectModel={(id) => void update(id, effort)}
      reasoningEffort={effort}
      onReasoningEffortChange={(value) => {
        if (modelId) void update(modelId, value);
      }}
      disabled={settingsDisabled || saving}
    />
  );
}

export const ChatComposer = memo(function ChatComposer({
  id,
  promptRef,
  attachments,
  initialModelId,
  initialReasoningEffort,
  onUpdateModelBinding,
  initialAuthorizationMode,
  onUpdateAuthorizationMode,
  busy,
  settingsDisabled,
  submitWhileLoading,
  activatedSkillName,
  setActivatedSkillName,
  traceRefreshKey,
  contextUsage,
  loadSkills,
  onSubmit,
  onStop,
  activePlan,
}: ChatComposerProps) {
  const host = useConversationProduct();
  const choices = useChatModels();
  return (
    <ChatPrompt
      ref={promptRef}
      activePlan={activePlan}
      disabled={false}
      loading={busy}
      submitWhileLoading={submitWhileLoading}
      placeholder={submitWhileLoading ? "补充当前任务…" : "发送消息或创建任务…"}
      maxFiles={8}
      maxFileSize={10 * 1024 * 1024}
      onError={(message) => toast.add({ type: "error", title: message })}
      onStop={() => void onStop()}
      onFilesAdded={(items) => {
        if (!id) {
          return;
        }
        for (const { token, file } of items) {
          void uploadConversationFile(id, token.id, file, host)
            .then((attachment) => {
              promptRef.current?.updateToken(token.id, {
                status: "ready",
                label: attachment.filename,
                mime: attachment.mime_type,
                meta: { fileId: attachment.id },
              });
            })
            .catch((cause) => {
              const error = getErrorMessage(cause);
              promptRef.current?.updateToken(token.id, { status: "failed", error });
              toast.add({ type: "error", title: error });
            });
        }
      }}
      onSubmit={(value) =>
        void onSubmit(value).catch((error: unknown) => {
          toast.add({ type: "error", title: getErrorMessage(error) });
        })
      }
      mentionSource={(query) => {
        const q = query.trim().toLowerCase();
        return attachments
          .filter((file) => !q || file.filename.toLowerCase().includes(q))
          .slice(0, 8)
          .map((file) => ({
            id: file.id,
            label: file.filename,
            kind: file.mime_type.startsWith("image/") ? "image" : "file",
            mime: file.mime_type,
            meta: { fileId: file.id },
          }));
      }}
      onSkillsLoad={loadSkills}
      onSlashCommand={(command) => {
        setActivatedSkillName(command.id);
        toast.add({ title: `已选择技能：${command.title}` });
      }}
      toolbarRender={
        activatedSkillName
          ? () => (
              <div className="px-3 pt-2">
                <Badge variant="secondary" className="h-7 gap-1 rounded-full pr-1.5 pl-2.5">
                  <span className="font-mono text-xs">{activatedSkillName}</span>
                  <button
                    type="button"
                    aria-label="取消技能"
                    className="rounded-full p-0.5 hover:bg-muted-foreground/20"
                    onClick={() => setActivatedSkillName(null)}
                  >
                    <XIcon className="size-3" />
                  </button>
                </Badge>
              </div>
            )
          : undefined
      }
      footerStartRender={() => (
        <>
          <CloudAuthorization
            key={`${id}:${initialAuthorizationMode}`}
            initialAuthorizationMode={initialAuthorizationMode}
            onUpdateAuthorizationMode={onUpdateAuthorizationMode}
            settingsDisabled={settingsDisabled}
          />
          <ChatContextUsage conversationId={id ?? ""} refreshKey={traceRefreshKey} running={busy} live={contextUsage} />
        </>
      )}
      footerEndRender={() => (
        <CloudModelControls
          key={JSON.stringify([id, initialModelId, initialReasoningEffort])}
          {...choices}
          initialModelId={initialModelId}
          initialReasoningEffort={initialReasoningEffort}
          onUpdateModelBinding={onUpdateModelBinding}
          settingsDisabled={settingsDisabled}
        />
      )}
    />
  );
});
