import type { ReactNode } from "react";

export function SteeringBubble({ source, children }: { source: "user" | "parent" | "pending"; children: ReactNode }) {
  return (
    <aside
      className="mr-auto w-fit max-w-full rounded-xl border border-dashed border-muted-foreground/40 bg-muted/50 px-3 py-2 text-sm wrap-anywhere"
      aria-label={source === "parent" ? "主 Agent 补充" : "用户补充"}
    >
      {source !== "pending" && <span className="mr-2 text-xs font-medium text-muted-foreground">补充</span>}
      {children}
      {source === "pending" && <p className="mt-1 text-xs text-muted-foreground">已发送，等待当前步骤结束后加入</p>}
    </aside>
  );
}
