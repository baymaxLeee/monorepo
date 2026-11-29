import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceLine,
  TraceTitle,
} from "@repo/design-system/shadcn/trace";
import { cn } from "@repo/shared";
import type { ComponentProps, ReactNode } from "react";
import { createContext, useContext, useEffect, useRef, useState } from "react";

import { MessageResponse } from "./message";

type ReasoningContextValue = {
  isOpen: boolean;
  isStreaming: boolean;
  duration?: number;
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
  duration?: number;
};

export function Reasoning({
  className,
  isStreaming = false,
  open,
  defaultOpen,
  onOpenChange,
  duration,
  children,
  ...props
}: ReasoningProps) {
  // An explicit user choice wins over automatic streaming open/close transitions.
  const [userOpen, setUserOpen] = useState<boolean | undefined>(defaultOpen);
  const startedAt = useRef<number | null>(null);
  const [observedDuration, setObservedDuration] = useState<number>();
  useEffect(() => {
    if (isStreaming) {
      const start = performance.now();
      startedAt.current = start;
      setObservedDuration(0);
      const timer = window.setInterval(() => {
        setObservedDuration(Math.floor((performance.now() - start) / 1000));
      }, 1000);
      return () => window.clearInterval(timer);
    } else if (startedAt.current !== null) {
      setObservedDuration(Math.round((performance.now() - startedAt.current) / 1000));
      startedAt.current = null;
    }
    return undefined;
  }, [isStreaming]);
  const isOpen = open ?? userOpen ?? isStreaming;
  const setIsOpen = (next: boolean) => {
    setUserOpen(next);
    onOpenChange?.(next);
  };
  return (
    <ReasoningContext value={{ isOpen, isStreaming, duration: duration ?? observedDuration, setIsOpen }}>
      <Trace className={cn("not-prose", className)} {...props}>
        <TraceCollapsible open={isOpen} onOpenChange={setIsOpen}>
          {children}
        </TraceCollapsible>
      </Trace>
    </ReasoningContext>
  );
}

export type ReasoningTriggerProps = ComponentProps<typeof TraceCollapsibleTrigger> & {
  getThinkingMessage?: (isStreaming: boolean, duration?: number) => ReactNode;
};

function thinkingMessage(streaming: boolean, duration?: number) {
  return streaming
    ? `思考中… ${duration ?? 0} 秒`
    : duration === undefined
      ? "思考过程"
      : duration === 0
        ? "思考不到 1 秒"
        : `思考了 ${duration} 秒`;
}

export function ReasoningTrigger({ children, getThinkingMessage = thinkingMessage, ...props }: ReasoningTriggerProps) {
  const { duration, isStreaming } = useReasoning();
  return (
    <TraceCollapsibleTrigger {...props}>
      <TraceLine status={isStreaming ? "running" : undefined}>
        <TraceTitle>{children ?? getThinkingMessage(isStreaming, duration)}</TraceTitle>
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
