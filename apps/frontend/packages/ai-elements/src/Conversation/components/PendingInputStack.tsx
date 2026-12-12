import { cn } from "@repo/shared";
import { memo } from "react";

import { SteeringBubble } from "./SteeringBubble";

export interface PendingAgentInput {
  id: string;
  text: string;
  mode: "follow-up" | "next-turn";
  state: "accepted" | "not_delivered";
}

export const PendingInputStack = memo(function PendingInputStack({ inputs }: { inputs: readonly PendingAgentInput[] }) {
  if (inputs.length === 0) return null;

  return (
    <div className="mx-auto flex max-h-[min(12rem,25dvh)] w-full max-w-3xl shrink-0 flex-col-reverse overflow-y-auto overscroll-contain px-4">
      <div className="flex shrink-0 flex-col gap-2 pb-2">
        {inputs.map((input) => (
          <div
            key={input.id}
            className={cn("flex w-full", input.mode === "follow-up" ? "justify-start" : "justify-end")}
            aria-label="待发送消息"
          >
            {input.mode === "follow-up" ? (
              <SteeringBubble source="pending">
                <span className="whitespace-pre-wrap">{input.text}</span>
              </SteeringBubble>
            ) : (
              <div className="flex max-w-[85%] flex-col items-end gap-1 rounded-2xl bg-muted px-4 py-2 leading-relaxed">
                <span className="whitespace-pre-wrap wrap-anywhere">{input.text}</span>
                <span className="text-xs text-muted-foreground">已排到下一项</span>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
});
