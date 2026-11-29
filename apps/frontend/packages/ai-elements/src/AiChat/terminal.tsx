import { CodeBlock, CodeBlockContent } from "@repo/design-system/shadcn/code-block";
import { Trace, TraceCollapsible, TraceCollapsibleContent } from "@repo/design-system/shadcn/trace";
import { useHighlightedCode } from "@repo/design-system/use-highlighted-code";
import { TerminalIcon } from "lucide-react";
import { useState, type ComponentProps } from "react";

import { ToolHeader, type ToolState } from "./tool";

export type TerminalProps = ComponentProps<"div"> & {
  command: string;
  output: string;
  isStreaming?: boolean;
  state?: ToolState;
  exitCode?: number;
  failed?: boolean;
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
};
export function Terminal({
  command,
  output,
  isStreaming = false,
  state,
  exitCode,
  failed = false,
  onOpenChange,
  open: controlledOpen,
  ...props
}: TerminalProps) {
  const [localOpen, setLocalOpen] = useState<boolean>();
  const open = controlledOpen ?? localOpen ?? (isStreaming && output.length > 0);
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setLocalOpen(next);
    onOpenChange?.(next);
  };
  const hasError = failed || (exitCode !== undefined && exitCode !== 0);
  const lines = useHighlightedCode(output, "ansi");
  const toolState = hasError ? "output-error" : (state ?? (isStreaming ? "input-available" : "output-available"));
  return (
    <Trace {...props}>
      <TraceCollapsible open={open} onOpenChange={setOpen}>
        <ToolHeader
          type="tool-bash"
          title={command}
          icon={<TerminalIcon />}
          state={toolState}
          preliminary={isStreaming && toolState === "output-available"}
          statusDetail={hasError && exitCode !== undefined ? `（退出码 ${exitCode}）` : undefined}
          className="rounded-lg focus-visible:ring-ring/30"
        />
        <TraceCollapsibleContent>
          <CodeBlock
            size="sm"
            className="rounded-xl border-0 bg-muted ring-1 ring-foreground/5 dark:bg-muted dark:ring-foreground/10"
          >
            <CodeBlockContent
              wrap
              className="max-h-64 group-data-[size=sm]/code-block:px-3 group-data-[size=sm]/code-block:py-3"
            >
              {lines.map((line, index) => (
                <span key={index} className="block min-h-lh min-w-0 wrap-anywhere">
                  {line}
                </span>
              ))}
            </CodeBlockContent>
          </CodeBlock>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
