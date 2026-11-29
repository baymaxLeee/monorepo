import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceLine,
  TraceTitle,
} from "@repo/design-system/shadcn/trace";
import { cn } from "@repo/shared";
import type { ComponentProps } from "react";
import { createContext, useContext, useState } from "react";

import { MessageResponse } from "./message";

type ReasoningContextValue = {
  isOpen: boolean;
  isStreaming: boolean;
  setIsOpen: (open: boolean) => void;
};

const ReasoningContext = createContext<ReasoningContextValue | null>(null);

export function useReasoning() {
  const context = useContext(ReasoningContext);
  if (!context) throw new Error("Reasoning components must be used within Reasoning");
  return context;
}

export type ReasoningProps = ComponentProps<"div"> & {
  isStreaming?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
};

export function Reasoning({
  className,
  isStreaming = false,
  open,
  defaultOpen,
  onOpenChange,
  children,
  ...props
}: ReasoningProps) {
  // An explicit user choice wins over automatic streaming open/close transitions.
  const [userOpen, setUserOpen] = useState<boolean | undefined>(defaultOpen);
  const isOpen = open ?? userOpen ?? isStreaming;
  const setIsOpen = (next: boolean) => {
    setUserOpen(next);
    onOpenChange?.(next);
  };
  return (
    <ReasoningContext value={{ isOpen, isStreaming, setIsOpen }}>
      <Trace className={cn("not-prose", className)} {...props}>
        <TraceCollapsible open={isOpen} onOpenChange={setIsOpen}>
          {children}
        </TraceCollapsible>
      </Trace>
    </ReasoningContext>
  );
}

export type ReasoningTriggerProps = ComponentProps<typeof TraceCollapsibleTrigger>;

export function ReasoningTrigger({ children, ...props }: ReasoningTriggerProps) {
  const { isStreaming } = useReasoning();
  return (
    <TraceCollapsibleTrigger {...props}>
      <TraceLine status={isStreaming ? "running" : undefined}>
        <TraceTitle>{children ?? (isStreaming ? "思考中…" : "思考过程")}</TraceTitle>
      </TraceLine>
    </TraceCollapsibleTrigger>
  );
}

export type ReasoningContentProps = ComponentProps<"div"> & { children: string };

export function ReasoningContent({ className, children, ...props }: ReasoningContentProps) {
  const { isStreaming } = useReasoning();
  return (
    <TraceCollapsibleContent
      keepMounted
      className={cn("my-2 ml-2 border-border pl-4 text-sm leading-relaxed", className)}
      {...props}
    >
      <MessageResponse isAnimating={isStreaming}>{children}</MessageResponse>
    </TraceCollapsibleContent>
  );
}

export type ReasoningAttachmentContentProps = ComponentProps<typeof TraceCollapsibleContent>;

export function ReasoningAttachmentContent({ className, ...props }: ReasoningAttachmentContentProps) {
  return <TraceCollapsibleContent keepMounted className={cn("pt-2", className)} {...props} />;
}
