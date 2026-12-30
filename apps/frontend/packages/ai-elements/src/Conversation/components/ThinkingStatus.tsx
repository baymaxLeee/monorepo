import type { ReasoningUIPart } from "ai/ui";
import { BrainIcon } from "lucide-react";
import { useEffect, useState } from "react";

const STATUS_HOLD_MS = 3000;
const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });

function statusText(summary: string) {
  const prose = summary.replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/gu, "");
  const heading = [...prose.matchAll(/^[ \t]*\*\*([^*\n]+)\*\*/gmu)].at(-1)?.[1];
  const text =
    heading ??
    Array.from(sentences.segment(prose), ({ segment }) => segment).findLast(
      (sentence) => /[。！？.!?]\s*$|\n$/u.test(sentence) && /\p{L}/u.test(sentence),
    );
  return text
    ?.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/\*\*|__|~~|`/gu, "")
    .trim();
}

function ThinkingSummary({ text }: { text: string }) {
  const [shown, setShown] = useState(() => ({ text, at: Date.now() }));
  useEffect(() => {
    if (text === shown.text) return;
    const remaining = STATUS_HOLD_MS - (Date.now() - shown.at);
    const timer = window.setTimeout(() => setShown({ text, at: Date.now() }), Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [text, shown]);
  return <span className="min-w-0 truncate"> · {shown.text}</span>;
}

export function ThinkingStatus({ reasoning }: { reasoning?: ReasoningUIPart }) {
  const summary = reasoning?.id && statusText(reasoning.text);
  return (
    <div role="status" className="flex min-w-0 items-center gap-2 text-sm leading-6 text-muted-foreground">
      <BrainIcon aria-hidden="true" strokeWidth={1.7} className="size-4 shrink-0" />
      <span className="shrink-0 shimmer motion-reduce:shimmer-none">正在思考</span>
      {summary && <ThinkingSummary key={reasoning.id} text={summary} />}
    </div>
  );
}
