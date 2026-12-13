import type { LocalSessionState } from "@repo/local-agent-runtime/bridge";

import {
  fuzzyFilter,
  getKeybindings,
  getSelectPageIndex,
  Input,
  matchesKey,
  SelectList,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "#tui";

import { safeText } from "./output";
import { statusLabels } from "./settings";
import { accent, assistant, failure, muted, selection, warning } from "./theme";

export interface Picker {
  title: string;
  prompt?: string;
  detail?: string;
  items: readonly { label: string; detail?: string }[];
  search?: string;
  selected: number;
  choose(index: number): void;
  cancel?(): void;
}

export class Choices {
  readonly capturesViewportInput = true;
  private readonly query?: Input;
  private list!: SelectList;
  private items: Array<Picker["items"][number] & { index: number }> = [];
  onSelect?: (index: number) => void;
  onCancel?: () => void;
  get focused() {
    return this.query?.focused ?? false;
  }
  set focused(value: boolean) {
    if (this.query) this.query.focused = value;
  }
  constructor(
    readonly picker: Picker,
    private readonly rows: () => number,
  ) {
    if (picker.search !== undefined) {
      this.query = new Input({ prompt: "搜索 › ", placeholder: "输入关键词" });
      this.query.setValue(picker.search);
    }
    this.filter();
  }
  invalidate() {
    this.query?.invalidate();
    this.list.invalidate();
  }
  private filter() {
    const query = this.query?.getValue() ?? "";
    this.items = fuzzyFilter(
      this.picker.items.map((item, index) => ({ ...item, index })),
      query,
      (item) => item.label + " " + (item.detail ?? ""),
    );
    const options = this.items.map(({ label, index }) => ({ label, value: String(index) }));
    if (this.picker.selected < 0) options.push({ value: "", label: "" });
    this.list = new SelectList(options, 8, selection);
    if (options.length)
      this.list.setSelectedIndex(query ? 0 : this.picker.selected < 0 ? options.length - 1 : this.picker.selected);
    this.list.onSelect = ({ value }) => {
      if (value) this.onSelect?.(Number(value));
    };
    this.list.onCancel = () => this.onCancel?.();
  }
  private get count() {
    return Math.min(this.items.length, 8, Math.max(1, this.rows() - 5 - (this.query ? 1 : 0)));
  }
  private get current() {
    const value = this.list.getSelectedItem()?.value;
    return value ? this.items.findIndex((item) => item.index === Number(value)) : -1;
  }
  handleInput(data: string) {
    const query = this.query?.getValue();
    if (!query && /^[1-9]$/.test(data) && Number(data) <= this.items.length) {
      this.list.setSelectedIndex(Number(data) - 1);
      return;
    }
    const kb = getKeybindings();
    const page = getSelectPageIndex(kb, data, this.current, this.items.length, this.count);
    if (page !== undefined) {
      if (this.items.length) this.list.setSelectedIndex(page);
      return;
    }
    if (
      !this.query ||
      matchesKey(data, "escape") ||
      matchesKey(data, "enter") ||
      kb.matches(data, "tui.select.up") ||
      kb.matches(data, "tui.select.down")
    ) {
      this.list.handleInput(data);
      return;
    }
    this.query.handleInput(data);
    if (this.query.getValue() !== query) this.filter();
  }
  render(width: number) {
    const { items, current, count } = this;
    const header = this.query?.render(width) ?? [];
    if (!count) return [...header, muted(truncateToWidth("没有匹配项", width))];
    const start = Math.max(0, Math.min(current - Math.floor(count / 2), items.length - count));
    const visible = items.slice(start, start + count).map(({ label, detail }, i) => ({
      label: start + i + 1 + ". " + safeText(label).replace(/\s+/g, " "),
      detail: detail ? safeText(detail) : "",
    }));
    const column = Math.max(...visible.map((item) => visibleWidth(item.label))) + 3;
    const inline = visible.every(({ detail }) => !/[\n\t]/.test(detail) && column + visibleWidth(detail) + 2 <= width);
    const rows: string[] = [];
    for (const [i, { label, detail }] of visible.entries()) {
      const focused = start + i === current;
      const prefix = focused ? "→ " : "  ";
      if (inline) {
        const gap = " ".repeat(column - visibleWidth(label));
        rows.push(focused ? accent(prefix + label + gap + detail) : prefix + label + gap + muted(detail));
      } else if (focused) {
        for (const [line, text] of wrapTextWithAnsi(label, Math.max(1, width - 2)).entries()) {
          rows.push(accent((line ? "  " : prefix) + text));
        }
        if (detail) {
          for (const text of wrapTextWithAnsi(detail.replaceAll("\t", "   "), Math.max(1, width - 4)))
            rows.push("    " + text);
        }
      } else rows.push(truncateToWidth(prefix + label, width, "…"));
    }
    if (count < items.length) rows.push(muted("  " + (current + 1) + "/" + items.length));
    return [...header, ...rows];
  }
}

const categoryNames = {
  system: "系统提示",
  tools: "工具定义",
  rules: "项目规则",
  skills: "技能",
  mcp: "MCP",
  memory: "记忆",
  conversation: "对话",
};
export function contextLabel({ contextUsage: u }: LocalSessionState, details = false) {
  if (!u || u.contextWindow <= 0) return details ? "尚无上下文统计" : "";
  const ratio = u.usedTokens / u.contextWindow;
  const label = "上下文 " + (u.estimated ? "约 " : "") + Math.round(100 * ratio) + "%";
  if (!details) {
    const value =
      label + " / " + (u.contextWindow >= 1000 ? Math.round(u.contextWindow / 1000) + "k" : u.contextWindow);
    return u.autoCompactAt > 0 && u.usedTokens >= u.autoCompactAt ? warning(value) : value;
  }
  const filled = Math.max(0, Math.min(20, Math.round(20 * ratio)));
  return [
    label + "  " + u.usedTokens + " / " + u.contextWindow + " tokens",
    "█".repeat(filled) + "░".repeat(20 - filled),
    "自动压缩阈值 " + u.autoCompactAt,
    ...u.categories.map(
      (c) => categoryNames[c.id] + "  " + c.tokens + "  " + ((100 * c.tokens) / u.contextWindow).toFixed(1) + "%",
    ),
    ...(u.compacted ? ["已压缩"] : []),
  ].join("\n");
}
export function statusLine(snapshot: LocalSessionState, model: string, width: number) {
  const { state, effort, policy } = statusLabels(snapshot);
  const color = {
    idle: assistant,
    running: accent,
    waiting: warning,
    interrupted: warning,
    cancelled: muted,
    error: failure,
  }[snapshot.status];
  const status = color(state);
  const permission = snapshot.authorizationMode === "full-access" ? warning(policy) : policy;
  const sep = muted(" · ");
  const reasoning = "推理 " + effort;
  const name = safeText(model).replace(/\s+/g, " ");
  const usage = contextLabel(snapshot);
  const full = [status, name, reasoning, permission, usage].filter(Boolean).join(sep);
  if (visibleWidth(full) <= width) return full;
  const summary = [status, reasoning, permission].join(sep);
  if (visibleWidth(summary) <= width)
    return summary + "\n" + truncateToWidth([usage, name].filter(Boolean).join(sep), width, "…");
  const prefix = reasoning + sep;
  return status + sep + permission + "\n" + prefix + truncateToWidth(name, width - visibleWidth(prefix), "…");
}
