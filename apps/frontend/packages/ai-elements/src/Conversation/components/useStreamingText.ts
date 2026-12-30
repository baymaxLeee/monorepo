// Copyright 2026 Vercel, Inc. and contributors. Apache-2.0, see NOTICE.
// Only smooth appended text. A mounted virtual row starts at the current
// snapshot and final content (including citation offsets) is available at once.
import { useEffect, useEffectEvent, useState } from "react";

function nextStreamingText(current: string, target: string) {
  if (!target.startsWith(current)) return target;
  const remaining = target.length - current.length;
  const step = remaining > 160 ? 6 : remaining > 80 ? 5 : remaining > 32 ? 3 : 2;
  const end = current.length + step;
  const last = target.charCodeAt(end - 1);
  return target.slice(0, last >= 0xd800 && last <= 0xdbff ? end + 1 : end);
}

export function useStreamingText(text: string, streaming: boolean) {
  const [visible, setVisible] = useState(text);
  // Small deltas already arrive at reading speed. Do not reset the clock
  // on every delta of a larger burst, or a continuous stream can starve it.
  const pending =
    streaming &&
    text.length - visible.length > 12 &&
    text.startsWith(visible) &&
    typeof window !== "undefined" &&
    !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const advance = useEffectEvent(() => {
    setVisible((current) => nextStreamingText(current, text));
  });
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(advance, 60);
    return () => window.clearInterval(timer);
  }, [pending]);
  if (!pending && visible !== text) setVisible(text);
  return pending ? visible : text;
}
