import { FileIcon, Tooltip, TooltipContent, TooltipTrigger } from "@repo/design-system";
import { cn } from "@repo/shared";
import { AlertCircle, RotateCcw, X } from "lucide-react";
import type { ReactNode } from "react";

export type FileTagStatus = "ready" | "uploading" | "failed";

function middleEllipsis(value: string, maxLength = 48) {
  if (value.length <= maxLength) return value;
  const extension = value.includes(".") ? value.slice(value.lastIndexOf(".")) : "";
  const keep = Math.max(8, maxLength - extension.length - 1);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return `${value.slice(0, head)}…${tail ? value.slice(-tail) : ""}${extension}`;
}

export function FileTag({
  filename,
  title,
  path = filename,
  onOpen,
  onRemove,
  onRetry,
  status = "ready",
  error,
  variant = "chip",
  className,
}: {
  filename: string;
  title?: string;
  path?: string;
  onOpen?: () => void;
  onRemove?: () => void;
  onRetry?: () => void;
  status?: FileTagStatus;
  error?: string;
  variant?: "chip" | "inline";
  className?: string;
}) {
  const label = title || filename;
  const displayLabel = middleEllipsis(label);
  const chip = variant === "chip";
  const content: ReactNode = (
    <>
      {status === "failed" ? (
        <AlertCircle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
      ) : (
        <FileIcon filename={filename} className={cn("shrink-0", chip ? "size-3.5" : "size-[1em] text-link")} />
      )}
      <span
        className={cn(
          "min-w-0 truncate",
          !chip && "-mb-0.5 pb-0.5 decoration-1 underline-offset-2 [text-underline-position:under]",
          !chip && onOpen && "group-hover/file-tag:underline group-focus-visible/file-tag:underline",
        )}
      >
        {displayLabel}
      </span>
    </>
  );
  const triggerClassName = cn(
    "inline-flex min-w-0 max-w-full items-center outline-none",
    chip
      ? "group/file-tag gap-1.5 rounded-md border border-border bg-muted px-2 py-0.5 align-middle font-normal leading-5 text-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
      : "group/file-tag gap-1 rounded-sm align-middle font-medium leading-[inherit] text-link",
    onOpen ? "cursor-pointer" : "cursor-default",
    status === "failed" && "border-destructive/50 text-destructive",
    className,
  );
  const chipStyle = chip ? { fontSize: "var(--text-compact)" } : undefined;
  return (
    <span className={cn("group/file-tag inline-flex max-w-full items-center gap-0.5 align-middle", chip && "min-w-0")}>
      {onOpen ? (
        <Tooltip>
          <TooltipTrigger
            render={<button type="button" aria-label={`打开文件 ${label}`} onClick={onOpen} />}
            className={triggerClassName}
            style={chipStyle}
          >
            {content}
          </TooltipTrigger>
          <TooltipContent className="w-max max-w-[var(--available-width)] whitespace-normal [overflow-wrap:anywhere]">
            {path}
          </TooltipContent>
        </Tooltip>
      ) : (
        <span className={triggerClassName} style={chipStyle} title={path} aria-label={`文件 ${label}`}>
          {content}
        </span>
      )}
      {onRetry ? (
        <button
          type="button"
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onClick={onRetry}
          aria-label={`重试上传 ${label}`}
          title="重试上传"
        >
          <RotateCcw className="size-3" aria-hidden="true" />
        </button>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring group-hover/file-tag:opacity-100"
          onClick={onRemove}
          aria-label={`移除 ${label}`}
          title="移除附件"
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      ) : null}
      {status === "failed" && error ? <span className="sr-only">{error}</span> : null}
    </span>
  );
}
