import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
} from "@repo/design-system/shadcn/code-block";
import { useHighlightedCode } from "@repo/design-system/use-highlighted-code";
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual";
import { useLayoutEffect, useRef, type ComponentProps } from "react";

import { Tool, ToolContent, ToolHeader, type ToolState, type ToolHeaderProps } from "./tool";

export type TerminalProps = ComponentProps<"div"> & {
  command: string;
  commandLabel?: string;
  icon?: ToolHeaderProps["icon"];
  toolName?: string;
  nested?: boolean;
  output: string;
  isStreaming?: boolean;
  state?: ToolState;
  exitCode?: number;
  backgrounded?: boolean;
  failed?: boolean;
  onOpenChange?: (open: boolean) => void;
  open?: boolean;
};
export function Terminal({
  command,
  commandLabel,
  icon,
  toolName = "bash",
  nested,
  output,
  isStreaming = false,
  state,
  exitCode,
  backgrounded,
  failed = false,
  onOpenChange,
  open,
  ...props
}: TerminalProps) {
  const hasError = failed || (exitCode !== undefined && exitCode !== 0);
  const toolState = hasError ? "output-error" : (state ?? (isStreaming ? "input-available" : "output-available"));
  return (
    <Tool {...props} nested={nested} open={open} onOpenChange={onOpenChange}>
      <ToolHeader
        type="dynamic-tool"
        icon={icon}
        toolName={toolName}
        title={commandLabel ?? command}
        nested={nested}
        state={toolState}
        statusLabel={backgrounded && !hasError && !isStreaming ? "已转入后台" : undefined}
        preliminary={isStreaming && toolState === "output-available"}
        statusDetail={hasError && exitCode !== undefined ? `（退出码 ${exitCode}）` : undefined}
      />
      <ToolContent>
        <pre className="max-h-56 overflow-auto rounded bg-muted/30 p-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
          {command}
        </pre>
        <TerminalLog output={output} isStreaming={isStreaming} />
      </ToolContent>
    </Tool>
  );
}

function TerminalLog({ output, isStreaming }: Pick<TerminalProps, "output" | "isStreaming">) {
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
    if (isStreaming && lines.length && followTailRef.current) {
      virtualizer.scrollToIndex(lines.length - 1, { align: "end" });
    }
  }, [isStreaming, lines.length, virtualizer]);
  return (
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
  );
}
