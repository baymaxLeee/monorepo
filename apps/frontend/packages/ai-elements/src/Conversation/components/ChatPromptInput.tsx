import { PromptInput, type PromptInputProps, type PromptInputRef } from "@repo/ai-elements/prompt-input";
import type { ReactNode, Ref } from "react";

export function ChatPromptInput({
  children,
  ...props
}: PromptInputProps & { ref?: Ref<PromptInputRef>; children?: ReactNode }) {
  return (
    <footer className="relative z-10 mx-auto w-full max-w-3xl shrink-0 space-y-2 bg-gradient-to-t from-background from-70% to-transparent px-4 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))]">
      {children}
      <PromptInput {...props} />
    </footer>
  );
}
