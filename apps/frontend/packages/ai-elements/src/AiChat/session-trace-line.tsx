import { TraceLine } from "@repo/design-system/shadcn/trace";
import { cn } from "@repo/shared";
import type { ComponentProps } from "react";

export type SessionTraceStatus = NonNullable<ComponentProps<typeof TraceLine>["status"]> | "completed" | "cancelled";

export function SessionTraceLine({
  status,
  className,
  ...props
}: Omit<ComponentProps<typeof TraceLine>, "status"> & { status?: SessionTraceStatus }) {
  return (
    <TraceLine
      status={status === "completed" || status === "cancelled" ? undefined : status}
      data-status={status}
      className={cn(
        status === "completed" && "*:data-[slot=trace-icon]:text-success-foreground",
        status === "cancelled" && "*:data-[slot=trace-icon]:text-warning-foreground",
        status === "running" && "*:data-[slot=trace-icon]:text-primary",
        className,
      )}
      {...props}
    />
  );
}
