import { FileIcon, Spinner, Tooltip, TooltipContent, TooltipTrigger } from "@repo/design-system";
import { cn } from "@repo/shared";
import { AlertCircle, RotateCcw, X } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

export type FileTagStatus = "ready" | "uploading" | "failed";

function middleEllipsis(value: string, maxLength = 48) {
  if (value.length <= maxLength) return value;
  const extension = value.includes(".") ? value.slice(value.lastIndexOf(".")) : "";
  const keep = Math.max(8, maxLength - extension.length - 1);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return `${value.slice(0, head)}…${tail ? value.slice(0, value.length - extension.length).slice(-tail) : ""}${extension}`;
}

export function FileTag({
  filename,
  thumbnailUrl,
  title,
  displayPath = filename,
  onOpen,
  onRemove,
  onRetry,
  status = "ready",
  error,
  variant = "chip",
  className,
}: {
  filename: string;
  thumbnailUrl?: string;
  title?: string;
  displayPath?: string;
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
  const [failedThumbnail, setFailedThumbnail] = useState<string>();
  const extensionAt = chip && label === filename ? displayLabel.lastIndexOf(".") : -1;
  const stem = extensionAt > 0 ? displayLabel.slice(0, extensionAt) : displayLabel;
  const labelRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = labelRef.current;
    if (!node) return;
    const measure = () => setClipped(node.scrollWidth > node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [stem, displayPath, clipped, onOpen]);
  const hint = displayPath !== label || displayLabel !== label || clipped ? displayPath : undefined;
  const actionClass =
    "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:size-11";
  const content: ReactNode = (
    <>
      {status === "failed" ? (
        <AlertCircle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
      ) : status === "uploading" ? (
        <Spinner className="size-3.5 shrink-0" aria-label="上传中" />
      ) : thumbnailUrl && thumbnailUrl !== failedThumbnail ? (
        <img
          src={thumbnailUrl}
          alt=""
          loading="lazy"
          className="size-5 shrink-0 rounded object-cover"
          onError={() => setFailedThumbnail(thumbnailUrl)}
        />
      ) : (
        <FileIcon
          filename={filename}
          className={cn("shrink-0", chip ? "size-3.5 text-muted-foreground" : "size-[1em] text-link")}
        />
      )}
      <span className={cn("min-w-0", chip && "inline-flex")}>
        <span
          ref={labelRef}
          className={cn(
            "block min-w-0 truncate",
            !chip && "-mb-0.5 pb-0.5 decoration-1 underline-offset-2 [text-underline-position:under]",
            !chip && onOpen && "group-hover/file-tag:underline group-focus-visible/file-tag:underline",
          )}
        >
          {stem}
        </span>
        {extensionAt > 0 && (
          <span className="min-w-0 shrink-0 max-w-[50%] truncate">{displayLabel.slice(extensionAt)}</span>
        )}
      </span>
    </>
  );
  const triggerClassName = cn(
    "inline-flex min-w-0 max-w-full items-center outline-none",
    chip
      ? "group/file-tag min-h-5 gap-1 rounded-full px-1 align-middle font-normal leading-5 text-foreground"
      : "group/file-tag gap-1 rounded-sm align-middle font-medium leading-[inherit] text-link",
    onOpen ? "cursor-pointer focus-visible:ring-2 focus-visible:ring-ring/50" : "cursor-default",
    chip && onOpen && "h-full",
    className,
  );
  const chipStyle = chip ? { fontSize: "var(--text-xs)" } : undefined;
  const trigger = onOpen ? (
    <button
      type="button"
      className={triggerClassName}
      style={chipStyle}
      aria-label={`打开文件 ${label}`}
      onClick={onOpen}
    >
      {content}
    </button>
  ) : (
    <span className={triggerClassName} style={chipStyle} title={hint} aria-label={`文件 ${label}`}>
      {content}
    </span>
  );
  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-0.5 align-middle",
        chip &&
          "h-6 max-w-[min(100%,12rem)] translate-y-[calc((1ex_-_1cap)/2)] rounded-full border border-border bg-background pointer-coarse:h-11",
        chip && onOpen && "transition-colors hover:bg-accent",
        status === "failed" && "border-destructive/50",
      )}
    >
      {onOpen && hint ? (
        <Tooltip>
          <TooltipTrigger render={trigger} />
          <TooltipContent
            className="w-max overflow-auto whitespace-normal [overflow-wrap:anywhere]"
            style={{
              animation: "none",
              maxWidth: "min(20rem, var(--available-width))",
              maxHeight: "min(10rem, var(--available-height))",
            }}
          >
            {hint}
          </TooltipContent>
        </Tooltip>
      ) : (
        trigger
      )}
      {onRetry ? (
        <button
          type="button"
          className={actionClass}
          onClick={onRetry}
          aria-label={`重试上传 ${label}`}
          title="重试上传"
        >
          <RotateCcw className="size-3" aria-hidden="true" />
        </button>
      ) : null}
      {onRemove ? (
        <button type="button" className={actionClass} onClick={onRemove} aria-label={`移除 ${label}`} title="移除附件">
          <X className="size-3" aria-hidden="true" />
        </button>
      ) : null}
      {status === "failed" && error ? <span className="sr-only">{error}</span> : null}
    </span>
  );
}
