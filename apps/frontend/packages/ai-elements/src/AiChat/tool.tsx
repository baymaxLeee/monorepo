// Copyright 2026 Vercel, Inc. and contributors. Apache-2.0, see NOTICE.
// Template ToolGroup, ToolCallItem and ToolPayload with the SDK's native states.
import { DisclosureChevron } from "@repo/design-system";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@repo/design-system/shadcn/collapsible";
import { cn } from "@repo/shared";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { ClockIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import { isValidElement, type ComponentProps, type ReactNode } from "react";

export type ToolPart = ToolUIPart | DynamicToolUIPart;
export type ToolState = ToolPart["state"];

const statusLabels = {
  "approval-requested": "等待授权",
  "approval-responded": "已回应",
  "input-available": "执行中",
  "input-streaming": "准备中",
  "output-available": "已完成",
  "output-denied": "已拒绝",
  "output-error": "失败",
} satisfies Record<ToolState, string>;

export type ToolProps = ComponentProps<typeof Collapsible> & { nested?: boolean };

export function Tool({ className, nested, ...props }: ToolProps) {
  return (
    <Collapsible
      className={cn("not-prose min-w-0 text-sm", nested && "ml-2 border-l border-border/80 py-0.5 pl-4", className)}
      {...props}
    />
  );
}

type ToolSummary = {
  icon?: LucideIcon;
  nested?: boolean;
  title?: string;
  state: ToolState;
  statusLabel?: string;
  statusDetail?: string;
};

export type ToolHeaderProps = Omit<ComponentProps<typeof CollapsibleTrigger>, "type" | "render"> &
  ToolSummary & {
    type: ToolPart["type"];
    toolName?: string;
    preliminary?: boolean;
  };

export function ToolHeader({
  type,
  toolName,
  icon,
  nested,
  title,
  state,
  preliminary,
  statusLabel,
  statusDetail,
  ...props
}: ToolHeaderProps) {
  return (
    <CollapsibleTrigger
      {...props}
      render={
        <ToolButton
          toolName={type === "dynamic-tool" ? toolName : type.slice("tool-".length)}
          icon={icon}
          nested={nested}
          title={title}
          state={preliminary ? "input-available" : state}
          statusLabel={statusLabel}
          statusDetail={statusDetail}
        />
      }
    />
  );
}

export function ToolButton({
  nested,
  toolName: name,
  icon: Icon = WrenchIcon,
  duration,
  issue,
  title,
  state: status,
  statusLabel,
  statusDetail,
  disabled,
  className,
  ...props
}: ComponentProps<"button"> & ToolSummary & { toolName?: string; duration?: ReactNode; issue?: string }) {
  const failed = status === "output-error" || status === "output-denied";
  const running = status === "input-available" || status === "input-streaming";
  const showStatus = (failed && !issue) || status === "approval-requested" || !!statusLabel;
  const label = title || name;
  const ActivityIcon = status === "approval-requested" ? ClockIcon : Icon;
  return (
    <button
      type="button"
      disabled={disabled}
      className={cn(
        "flex max-w-full min-w-0 items-center gap-2 rounded-sm py-0.5 text-left text-sm leading-6 text-muted-foreground transition-colors enabled:cursor-pointer enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default pointer-coarse:min-h-11",
        className,
      )}
      {...props}
    >
      <ActivityIcon
        aria-hidden="true"
        strokeWidth={1.7}
        className={cn("size-4 shrink-0", running && "motion-safe:animate-pulse")}
      />
      {duration && <span className="shrink-0 tabular-nums">{duration}</span>}
      {nested && name && label !== name.replace(/[_-]+/gu, " ") && (
        <span className="sr-only">{name.replace(/[_-]+/gu, " ")}</span>
      )}
      <span className={cn("min-w-0 truncate", running && "shimmer motion-reduce:shimmer-none")} title={label}>
        {label}
      </span>
      {(!failed || !issue) && (
        <span
          title={statusLabel}
          className={cn(
            "text-xs tabular-nums",
            statusLabel && !failed ? "min-w-0 truncate" : "shrink-0 whitespace-nowrap",
            failed && "text-destructive",
            !showStatus && "sr-only",
          )}
        >
          {statusLabel ?? statusLabels[status]}
          {failed && statusDetail}
        </span>
      )}
      {issue && <span className="shrink-0 whitespace-nowrap text-xs text-destructive">{issue}</span>}
      {!failed && statusDetail && <span className="shrink-0 text-xs tabular-nums">{statusDetail}</span>}
      {!disabled && <DisclosureChevron className="-ml-1" expanded={props["aria-expanded"]} />}
    </button>
  );
}

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;
export function ToolContent({ className, ...props }: ToolContentProps) {
  return (
    <CollapsibleContent
      className={cn("ml-2 min-w-0 space-y-1.5 border-l border-border/40 pt-1 pb-2 pl-3", className)}
      {...props}
    />
  );
}

function formatPayload(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export type ToolJsonBlockProps = ComponentProps<"pre"> & { value: unknown };
export function ToolJsonBlock({ className, value, ...props }: ToolJsonBlockProps) {
  return (
    <pre
      className={cn(
        "max-h-56 overflow-auto rounded bg-muted/30 p-2 font-mono text-[11px] leading-5 whitespace-pre-wrap text-muted-foreground wrap-anywhere",
        className,
      )}
      {...props}
    >
      {formatPayload(value)}
    </pre>
  );
}

function ToolPayload({ label, value, error }: { label: string; value: unknown; error?: boolean }) {
  if (value === undefined) return null;
  const text = formatPayload(value);
  return (
    <div className="space-y-1">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <ToolJsonBlock
        className={error ? "bg-destructive/10 text-destructive" : undefined}
        value={text.length > 4000 ? text.slice(0, 4000) + "\n…" : text}
      />
    </div>
  );
}

export type ToolInputProps = ComponentProps<"div"> & { input: ToolPart["input"] };
export function ToolInput({ input, ...props }: ToolInputProps) {
  return input === undefined ? null : (
    <div {...props}>
      <ToolPayload label="输入参数" value={input} />
    </div>
  );
}

export type ToolOutputProps = ComponentProps<"div"> & { output: ToolPart["output"]; errorText?: ToolPart["errorText"] };
export function ToolOutput({ output, errorText, ...props }: ToolOutputProps) {
  if (output === undefined && !errorText) return null;
  return (
    <div {...props}>
      {errorText && <ToolPayload label="错误" error value={errorText} />}
      {isValidElement(output) ? output : <ToolPayload label="执行结果" value={output} />}
    </div>
  );
}
