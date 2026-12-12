import { cn } from "@repo/shared";
import type { ReactNode } from "react";

export function SteeringBubble({ source, children }: { source: "user" | "parent" | "pending"; children: ReactNode }) {
  const parent = source === "parent";
  return (
    <aside
      className={cn(
        "w-fit rounded-xl px-3 py-2 text-sm wrap-anywhere",
        parent
          ? "ml-auto max-w-[80%] bg-muted"
          : "mr-auto max-w-full border border-dashed border-muted-foreground/40 bg-muted/50",
      )}
      aria-label={parent ? "Agent 消息" : "用户补充"}
    >
      {source !== "pending" && (
        <span className="mr-2 text-xs font-medium text-muted-foreground">{parent ? "主 Agent" : "补充"}</span>
      )}
      {children}
      {source === "pending" && <p className="mt-1 text-xs text-muted-foreground">已发送，等待当前步骤结束后加入</p>}
    </aside>
  );
}
