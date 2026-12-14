import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from "@repo/design-system/shadcn/code-block";
import { Trace, TraceCollapsible, TraceCollapsibleContent } from "@repo/design-system/shadcn/trace";
import { useHighlightedCode } from "@repo/design-system/use-highlighted-code";
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import { TerminalIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";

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
  const logRef = useRef<HTMLPreElement>(null);
  const followTailRef = useRef(true);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => logRef.current,
    estimateSize: () => 20,
    overscan: 12,
    initialRect: { width: 640, height: 256 },
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      return height > 0 ? height : 20;
    },
    observeElementRect: (instance, callback) =>
      observeElementRect(instance, (rect) => callback(rect.width || rect.height ? rect : { width: 640, height: 256 })),
  });
  useLayoutEffect(() => {
    if (open && isStreaming && lines.length && followTailRef.current) {
      virtualizer.scrollToIndex(lines.length - 1, { align: "end" });
    }
  }, [isStreaming, lines.length, open, virtualizer]);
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
            <CodeBlockActions>
              <CodeBlockCopyButton value={output} />
            </CodeBlockActions>
            <CodeBlockContent
              ref={logRef}
              wrap
              className="max-h-64 group-data-[size=sm]/code-block:px-3 group-data-[size=sm]/code-block:py-3"
              onScroll={(event) => {
                const log = event.currentTarget;
                followTailRef.current = log.scrollHeight - log.scrollTop - log.clientHeight <= 24;
              }}
            >
              <span className="relative block min-w-0" style={{ height: virtualizer.getTotalSize() }}>
                {virtualizer.getVirtualItems().map((item) => (
                  <span
                    key={item.key}
                    ref={virtualizer.measureElement}
                    data-index={item.index}
                    data-terminal-line={item.index + 1}
                    className="absolute top-0 left-0 block min-h-lh w-full min-w-0 wrap-anywhere"
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    {lines[item.index]}
                  </span>
                ))}
              </span>
            </CodeBlockContent>
          </CodeBlock>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
