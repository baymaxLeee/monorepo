// Copyright 2026 Vercel, Inc. and contributors. Apache-2.0, see NOTICE.
import { ToolButton } from "@repo/ai-elements";
import { DisclosureChevron } from "@repo/design-system";
import { useEffect, useState } from "react";

import { disclosureKey, type ToolGroupBlock } from "./tool-groups";

export function formatTurnDuration(durationMs: number): string {
  const seconds = Math.floor(durationMs / 1000);
  if (seconds === 0) return "不到 1 秒";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder === 0 ? `${minutes} 分钟` : `${minutes} 分 ${remainder} 秒`;
}

function Elapsed({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now > start ? <>，已用时 {formatTurnDuration(now - start)}</> : null;
}

export function ToolGroup({
  group,
  toggle,
  duration,
  startedAt,
}: {
  group: ToolGroupBlock;
  toggle(id: string, open: boolean): void;
  duration?: string;
  startedAt?: string;
}) {
  const { open } = group;
  const onClick = () => toggle(disclosureKey(group), !open);
  const start = startedAt && Date.parse(startedAt);
  if (group.kind === "turn")
    return (
      <button
        type="button"
        className="not-prose flex w-fit max-w-full cursor-pointer items-center gap-1.5 rounded-sm py-0.5 text-sm leading-6 text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11"
        aria-expanded={open}
        onClick={onClick}
      >
        <span className="truncate">
          {duration ?? group.label}
          {start && !duration ? <Elapsed start={start} /> : null}
        </span>
        {!open && group.issue && <span className="shrink-0 text-xs text-destructive">{group.issue}</span>}
        <DisclosureChevron expanded={open} />
      </button>
    );
  return (
    <div className="not-prose min-w-0">
      <ToolButton
        aria-expanded={open}
        onClick={onClick}
        duration={duration}
        issue={group.issue}
        icon={group.icon}
        title={group.label}
        state={group.state}
        statusLabel={group.detail}
        disabled={!group.expandable}
      />
    </div>
  );
}
