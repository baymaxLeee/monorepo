import { Container, MouseRegion, Spacer, Text, type Component, type TuiMouseEvent } from "#tui";

import { muted } from "./theme";

function clickableRow(content: Component, toggle: (width: number) => void) {
  return new MouseRegion(content, (event) => {
    if (event.type !== "click" || event.button !== "left") return;
    toggle(event.width);
    return { handled: true };
  });
}

class TurnRow extends Container {
  constructor(
    readonly kind: "process" | "text" | "thinking",
    public expanded: boolean,
  ) {
    super();
  }

  addTool(tool: Component, onExpand?: (width: number) => void) {
    this.addChild(
      clickableRow(tool, (width) => {
        this.expanded = !this.expanded;
        if (this.expanded) onExpand?.(width);
      }),
    );
  }
}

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

// Keep the original components in order. The collapsed view reuses the final
// Markdown and file components without rendering the hidden tool logs.
export class TurnView implements Component {
  private readonly full = new Container();
  private summary?: Container;
  private readonly thinking = new Set<Component>();
  private readonly answers = new Set<Component>();
  private readonly files = new Map<string, Text>();
  private stepStart = 0;

  constructor(
    private expanded: boolean,
    private readonly showThinking: () => boolean,
    private readonly fullscreen: () => boolean,
    private readonly onExpand?: (width: number) => void,
  ) {}

  row(kind: TurnRow["kind"]) {
    const row = new TurnRow(kind, this.expanded);
    const previous = this.full.children.at(-1);
    if (previous && (kind === "text" || (previous instanceof TurnRow && previous.kind === "text")))
      row.addChild(new Spacer());
    this.full.addChild(row);
    if (kind === "thinking") this.thinking.add(row);
    if (kind === "text") this.answers.add(row);
    return row;
  }

  file(id: string, label: string) {
    const existing = this.files.get(id);
    if (existing) existing.setText(label);
    else {
      const item = new Text(label, 0, 0);
      this.files.set(id, item);
      this.full.addChild(item);
    }
  }

  boundary(step = false) {
    this.answers.clear();
    if (step) this.stepStart = this.full.children.length;
  }

  resetStep() {
    this.answers.clear();
    const removed = this.full.children.splice(this.stepStart);
    for (const row of removed) this.thinking.delete(row);
    for (const [id, file] of this.files) if (removed.includes(file)) this.files.delete(id);
  }

  setExpanded(expanded: boolean) {
    this.expanded = expanded;
    for (const row of this.full.children) if (row instanceof TurnRow) row.expanded = expanded;
  }

  private disclosure(label: string, action: string) {
    const keyboard = new Text(muted(label + "  Ctrl+O " + action), 0, 0);
    const pointer = new Text(muted(label + "  点击" + action + " · Ctrl+O 全部"), 0, 0);
    return clickableRow(
      {
        invalidate: () => {
          keyboard.invalidate();
          pointer.invalidate();
        },
        render: (width) => (this.fullscreen() ? pointer : keyboard).render(width),
      },
      (width) => {
        this.expanded = !this.expanded;
        if (this.expanded) this.onExpand?.(width);
      },
    );
  }

  finish({ status, time }: NonNullable<ReturnType<typeof turnSummary>>) {
    if (status !== "completed") {
      const label = status === "failed" ? "失败" : "已停止";
      this.full.children.unshift(new Text(muted("  " + label + (time ? " · " + time : "")), 0, 0));
      return;
    }
    const visible = new Set<Component>([...this.answers, ...this.files.values()]);
    const folded = this.full.children.some((row) => !(row instanceof Spacer) && !visible.has(row));
    if (folded) {
      const label = "执行过程" + (time ? " · " + time : "");
      this.summary = new Container();
      this.summary.addChild(this.disclosure("▸ " + label, "展开"));
      for (const thought of this.thinking)
        this.summary.addChild({
          invalidate: () => thought.invalidate(),
          render: (width) => (this.showThinking() ? thought.render(width) : []),
        });
      for (const answer of this.answers) this.summary.addChild(answer);
      for (const file of this.files.values()) this.summary.addChild(file);
      this.full.children.unshift(this.disclosure("▾ " + label, "收起"));
    } else if (time) this.full.children.unshift(new Text(muted("  " + time), 0, 0));
  }

  invalidate() {
    this.full.invalidate();
    this.summary?.invalidate();
  }

  private get body() {
    return this.summary && !this.expanded ? this.summary : this.full;
  }

  handleMouse(event: TuiMouseEvent) {
    return this.body.handleMouse(event);
  }

  render(width: number) {
    return this.body.render(width);
  }
}
