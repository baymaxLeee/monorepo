import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { cn } from "@repo/shared";
import { ChevronLeftIcon, ChevronRightIcon, Loader2Icon, XIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { ModalLayerProvider, useModalLayer } from "../overlays/portal-layer";
import type { ImagePreviewProps } from "./interface";

const ICON_BUTTON =
  "pointer-events-auto inline-flex items-center justify-center rounded-full border border-border bg-background text-foreground shadow-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";

export function ImagePreview({
  images,
  open,
  index,
  onOpenChange,
  onIndexChange,
  loop = true,
  className,
}: ImagePreviewProps) {
  const layer = useModalLayer();
  const count = images.length;
  const safeIndex = Math.min(Math.max(index, 0), Math.max(count - 1, 0));
  const current = images[safeIndex];
  const [expandedSrc, setExpandedSrc] = useState<string>();
  const [failedSrc, setFailedSrc] = useState<string>();
  const expanded = Boolean(current?.src && current.src === expandedSrc);
  const multiple = count > 1;

  const go = useCallback(
    (delta: number) => {
      if (count === 0) {
        return;
      }
      const raw = safeIndex + delta;
      const next = loop ? (raw + count) % count : Math.min(Math.max(raw, 0), count - 1);
      onIndexChange(next);
    },
    [count, loop, onIndexChange, safeIndex],
  );

  useEffect(() => {
    if (!open || !multiple) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        go(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        go(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, multiple, go]);

  const canPrev = loop || safeIndex > 0;
  const canNext = loop || safeIndex < count - 1;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          className="fixed inset-0 z-50 bg-muted/60 backdrop-blur-xs data-closed:animate-out data-closed:fade-out-0 data-open:animate-in data-open:fade-in-0"
          style={{ zIndex: layer.modalZIndex - 1 }}
        />
        <DialogPrimitive.Popup
          aria-describedby={undefined}
          className={cn(
            "pointer-events-none fixed inset-0 z-50 flex flex-col outline-none data-closed:animate-out data-closed:fade-out-0 data-open:animate-in data-open:fade-in-0",
            className,
          )}
          style={{ zIndex: layer.modalZIndex }}
        >
          <ModalLayerProvider layer={layer}>
            <DialogPrimitive.Title className="sr-only">图片预览</DialogPrimitive.Title>

            <div className="flex items-center justify-between gap-2 px-4 py-3">
              <span className="pointer-events-auto min-w-0 truncate text-sm text-foreground tabular-nums">
                {multiple ? `${safeIndex + 1} / ${count}` : current?.alt}
              </span>
              <div className="flex items-center gap-2">
                <DialogPrimitive.Close aria-label="关闭" className={cn(ICON_BUTTON, "size-9")}>
                  <XIcon className="size-5" />
                </DialogPrimitive.Close>
              </div>
            </div>

            <div className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-6 sm:px-16">
              {multiple ? (
                <button
                  type="button"
                  aria-label="上一张"
                  disabled={!canPrev}
                  onClick={() => go(-1)}
                  className={cn(ICON_BUTTON, "absolute z-10 left-2 size-10 sm:left-4")}
                >
                  <ChevronLeftIcon className="size-6" />
                </button>
              ) : null}

              {current?.error || (current?.src && failedSrc === current.src) ? (
                <p role="alert" className="text-muted-foreground">
                  无法加载图片
                </p>
              ) : current?.src ? (
                <div className={cn("flex h-full w-full", expanded && "pointer-events-auto overflow-auto")}>
                  <button
                    type="button"
                    aria-label={expanded ? "适应窗口" : "查看原始尺寸"}
                    aria-pressed={expanded}
                    onClick={() => setExpandedSrc(expanded ? undefined : current.src!)}
                    className={cn(
                      "pointer-events-auto m-auto block shrink-0 rounded-2xl focus-visible:outline-ring",
                      expanded ? "cursor-zoom-out" : "max-h-full max-w-full cursor-zoom-in",
                    )}
                  >
                    <img
                      src={current.src}
                      alt={current.alt ?? ""}
                      draggable={false}
                      onError={() => setFailedSrc(current.src!)}
                      className={cn(
                        "block select-none object-contain",
                        !expanded && "rounded-2xl shadow-lg",
                        expanded ? "max-w-none" : "max-h-[calc(100dvh-6rem)] max-w-full",
                      )}
                    />
                  </button>
                </div>
              ) : (
                <Loader2Icon
                  role="status"
                  aria-label="正在加载图片"
                  className="size-8 animate-spin text-muted-foreground"
                />
              )}

              {multiple ? (
                <button
                  type="button"
                  aria-label="下一张"
                  disabled={!canNext}
                  onClick={() => go(1)}
                  className={cn(ICON_BUTTON, "absolute z-10 right-2 size-10 sm:right-4")}
                >
                  <ChevronRightIcon className="size-6" />
                </button>
              ) : null}
            </div>

            {current?.caption ? (
              <div className="pointer-events-auto px-4 pb-5 text-center text-sm text-muted-foreground">
                {current.caption}
              </div>
            ) : null}
          </ModalLayerProvider>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
