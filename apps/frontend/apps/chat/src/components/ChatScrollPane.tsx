import { useEffect, useRef, type ReactNode, type UIEvent } from "react";

export function ChatScrollPane({ viewportSelector, children }: { viewportSelector: string; children: ReactNode }) {
  const thumb = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLElement | null>(null);
  const timeout = useRef<number | undefined>(undefined);
  const drag = useRef<{ y: number; top: number; scale: number } | null>(null);

  useEffect(() => () => window.clearTimeout(timeout.current), []);

  function scheduleHide() {
    window.clearTimeout(timeout.current);
    if (!drag.current) {
      timeout.current = window.setTimeout(() => {
        thumb.current?.removeAttribute("data-visible");
        viewport.current = null;
      }, 650);
    }
  }

  function handleScroll(event: UIEvent<HTMLDivElement>) {
    const target = event.target;
    const bar = thumb.current;
    if (!(target instanceof HTMLElement) || !target.matches(viewportSelector) || !bar) return;
    const height = target.clientHeight;
    const range = target.scrollHeight - height;
    if (range <= 0 || !height) return;
    const length = Math.min(height, 48, Math.max(18, (height * height) / target.scrollHeight));
    const progress = Math.max(0, Math.min(1, target.scrollTop / range));
    const offset = target.getBoundingClientRect().top - event.currentTarget.getBoundingClientRect().top;
    bar.style.height = `${length}px`;
    bar.style.transform = `translateY(${offset + (height - length) * progress}px)`;
    bar.dataset.visible = "";
    viewport.current = target;
    scheduleHide();
  }

  return (
    <div
      onScrollCapture={handleScroll}
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col [&_.cm-scroller]:[scrollbar-width:none]"
    >
      {children}
      <div
        ref={thumb}
        data-slot="chat-scroll-thumb"
        aria-hidden="true"
        className="pointer-events-none absolute top-0 right-px z-10 w-2 touch-none rounded-full opacity-0 transition-opacity duration-150 before:absolute before:inset-y-0 before:right-px before:w-1 before:rounded-full before:bg-foreground/30 data-visible:pointer-events-auto data-visible:opacity-100 data-visible:duration-0 motion-reduce:transition-none"
        onPointerDown={(event) => {
          const target = viewport.current;
          if (!target || event.button !== 0) return;
          const travel = target.clientHeight - event.currentTarget.offsetHeight;
          if (travel <= 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          window.clearTimeout(timeout.current);
          drag.current = {
            y: event.clientY,
            top: target.scrollTop,
            scale: (target.scrollHeight - target.clientHeight) / travel,
          };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start && viewport.current && event.currentTarget.hasPointerCapture(event.pointerId))
            viewport.current.scrollTop = start.top + (event.clientY - start.y) * start.scale;
        }}
        onLostPointerCapture={() => {
          drag.current = null;
          scheduleHide();
        }}
      />
    </div>
  );
}
