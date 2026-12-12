import { Badge } from "@repo/design-system/shadcn/badge";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceTitle,
} from "@repo/design-system/shadcn/trace";
import { BotIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { SessionTraceLine } from "./session-trace-line";
import { workflowTraceStatus, type WorkflowStatus } from "./workflow";

export type SubagentProps = ComponentProps<typeof TraceCollapsible>;
export function Subagent(props: SubagentProps) {
  return (
    <Trace>
      <TraceCollapsible {...props} />
    </Trace>
  );
}
export type SubagentHeaderProps = ComponentProps<typeof TraceCollapsibleTrigger> & {
  name: string;
  collapsible?: boolean;
  icon?: ReactNode;
  statusLabel?: string;
  model?: string;
  status?: WorkflowStatus;
};
export function SubagentHeader({
  name,
  icon,
  model,
  status,
  statusLabel,
  collapsible = true,
  ...props
}: SubagentHeaderProps) {
  const summary = (
    <SessionTraceLine status={workflowTraceStatus(status)}>
      <TraceIcon>{icon ?? <BotIcon />}</TraceIcon>
      <TraceTitle title={name} className="font-medium">
        {name}
      </TraceTitle>
      {statusLabel ? <TraceDescription className="text-xs text-current">{statusLabel}</TraceDescription> : null}
      {model ? <Badge variant="secondary">{model}</Badge> : null}
    </SessionTraceLine>
  );
  if (!collapsible) return summary;
  return (
    <TraceCollapsibleTrigger aria-label={statusLabel ? `${name} · ${statusLabel}` : name} {...props}>
      {summary}
    </TraceCollapsibleTrigger>
  );
}
export function SubagentContent({ children, ...props }: ComponentProps<typeof TraceCollapsibleContent>) {
  return (
    <TraceCollapsibleContent keepMounted {...props}>
      <Trace>{children}</Trace>
    </TraceCollapsibleContent>
  );
}
