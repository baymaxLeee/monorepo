import { TraceCollapsibleContent } from "@repo/design-system/shadcn/trace";
import { cn } from "@repo/shared";
import type { ComponentProps } from "react";

import { MessageResponse } from "./message-response";
import { useReasoning } from "./reasoning";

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
