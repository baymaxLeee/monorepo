import { Container, Spacer, MouseRegion, type Component, type TuiMouseEvent } from "#tui";

import { muted } from "../theme/theme.ts";
import type { AssistantMessageComponent } from "./assistant-message.ts";
import { ExpandableText, isExpandable, type Expandable } from "./expandable-text.ts";
import { keyDisplayText } from "./keybinding-hints.ts";
import { ThemedText } from "./themed-text.ts";
import { ToolExecutionComponent } from "./tool-execution.ts";

function duration(ms: unknown) {
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0) return "";
  const seconds = Math.floor(ms / 1000);
  if (!seconds) return "用时不到 1 秒";
  if (seconds < 60) return "用时 " + seconds + " 秒";
  const minutes = Math.floor(seconds / 60);
  return "用时 " + minutes + (seconds % 60 ? " 分 " + (seconds % 60) + " 秒" : " 分钟");
}

export function turnSummary(metadata: unknown) {
  if (!metadata || typeof metadata !== "object" || !("status" in metadata)) return;
  const { status } = metadata;
  if (status !== "completed" && status !== "cancelled" && status !== "failed") return;
  return { status, time: duration("durationMs" in metadata ? metadata.durationMs : undefined) } as const;
}

// The summary references the original components, so toggling never replays the stream.
export class TurnView extends Container implements Expandable {
  private readonly full = new Container();
  private summary?: Container;
  private header?: ExpandableText;
  private readonly thoughts = new Set<AssistantMessageComponent>();
  private readonly answers = new Set<Component>();
  private readonly files = new Map<string, Container>();
  private stepStart = 0;
  private readonly replacedFiles = new Map<Container, Component>();
  constructor(
    private expanded: boolean,
    private readonly fullscreen: () => boolean,
    private readonly onExpand?: (event: TuiMouseEvent) => void,
    private readonly hover?: (row?: ThemedText) => void,
  ) {
    super();
    this.addChild(this.full);
  }

  addText(view: AssistantMessageComponent, reasoning: boolean) {
    if (reasoning) this.thoughts.add(view);
    else this.answers.add(view);
    this.full.addChild(view);
  }

  addProcess(view: Component) {
    this.boundary();
    if (view instanceof ToolExecutionComponent) view.setExpanded(this.expanded);
    this.full.addChild(view);
  }

  file(id: string, item: Component) {
    let row = this.files.get(id);
    if (!row) {
      row = new Container();
      this.files.set(id, row);
      this.full.addChild(row);
    }
    if (row.children[0] && !this.replacedFiles.has(row) && this.full.children.indexOf(row) < this.stepStart)
      this.replacedFiles.set(row, row.children[0]);
    row.clear();
    row.addChild(item);
  }

  boundary(step = false) {
    this.answers.clear();
    if (step) {
      this.stepStart = this.full.children.length;
      this.replacedFiles.clear();
    }
  }
  resetStep() {
    this.answers.clear();
    const removed = new Set(this.full.children.splice(this.stepStart));
    for (const thought of this.thoughts) if (removed.has(thought)) this.thoughts.delete(thought);
    for (const [id, file] of this.files) if (removed.has(file)) this.files.delete(id);
    for (const [row, previous] of this.replacedFiles) {
      row.clear();
      row.addChild(previous);
    }
    this.replacedFiles.clear();
    return removed;
  }
  setExpanded(expanded: boolean, expandTools = true) {
    if (this.header && this.summary && expanded !== this.expanded) {
      this.header.setExpanded(expanded);
      this.removeChild(this.expanded ? this.full : this.summary);
      this.addChild(expanded ? this.full : this.summary);
    }
    this.expanded = expanded;
    if (expandTools) {
      for (const child of this.full.children) {
        if (isExpandable(child)) child.setExpanded(expanded);
      }
    }
  }
  setOutputPad(padding: number) {
    for (const child of this.full.children) {
      if ("setOutputPad" in child && typeof child.setOutputPad === "function") child.setOutputPad(padding);
    }
  }
  setHideThinkingBlock(hide: boolean) {
    for (const thought of this.thoughts) thought.setHideThinkingBlock(hide);
  }
  finish({ status, time }: NonNullable<ReturnType<typeof turnSummary>>) {
    this.replacedFiles.clear();
    if (status !== "completed") {
      for (const child of this.full.children) if (child instanceof ToolExecutionComponent) child.stop(status);
      const label = status === "failed" ? "失败" : "已停止";
      this.full.children.unshift(
        new Spacer(1),
        new ThemedText(() => muted("  " + label + (time ? " · " + time : "")), 0, 0),
      );
      return;
    }
    const visible = new Set<Component>([...this.answers, ...this.files.values()]);
    if (this.full.children.every((row) => visible.has(row))) {
      if (time) this.full.children.unshift(new ThemedText(() => muted("  " + time), 0, 0));
      return;
    }
    this.summary = new Container();
    for (const child of this.full.children) {
      if (visible.has(child)) this.summary.addChild(child);
    }

    const label = "执行过程" + (time ? " · " + time : "");
    const hint = (action: string) => {
      const shortcut = keyDisplayText("app.tools.expand");
      if (!shortcut) return this.fullscreen() ? "点击" + action : "";
      return this.fullscreen() ? `点击${action} · ${shortcut} 全部` : `${shortcut} ${action}`;
    };
    const header = new ExpandableText(
      () => muted(`▸ ${label}  ${hint("展开")}`),
      () => muted(`▾ ${label}  ${hint("收起")}`),
      this.expanded,
    );
    this.header = header;
    this.clear();
    this.addChild(new Spacer(1));
    this.addChild(
      new MouseRegion(header, (event) => {
        if (event.type === "move") {
          this.hover?.(header);
          return { handled: true };
        }
        // Claim the left press before the viewport can start selecting text.
        if (event.type === "press" && event.button === "left") return { capture: true };
        if (event.type !== "click" || (event.button !== "left" && event.button !== "none")) return;
        this.setExpanded(!this.expanded, false);
        if (this.expanded) this.onExpand?.(event);
        return { handled: true };
      }),
    );
    this.addChild(this.expanded ? this.full : this.summary);
  }

  override invalidate() {
    super.invalidate();
    if (this.summary && !this.expanded) this.full.invalidate();
  }
}
