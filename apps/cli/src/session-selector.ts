import type { LocalSessionSnapshot, LocalSessionSummary } from "@repo/local-agent-runtime/bridge";

import { getKeybindings, getSelectPageIndex, Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from "#tui";

import { safeText, messageText } from "./output";
import { filterAndSortSessions, parseSearchQuery, type SortMode, type SessionInfo } from "./session-search";
import { accent, muted, warning } from "./theme";

export interface SessionMenu {
  items: LocalSessionSummary[];
  current?: string;
  query: string;
  get(id: string): Promise<Pick<LocalSessionSnapshot, "messages">>;
  choose(id: string): void;
  cancel?(): void;
}

export class SessionSelector {
  readonly capturesViewportInput = true;
  private readonly input = new Input({ prompt: "搜索 › ", placeholder: "标题、项目、ID" });
  private readonly all: SessionInfo[];
  private matches: SessionInfo[] = [];
  private readonly reads = new Map<string, Promise<string>>();
  private sort: SortMode = "relevance";
  private named = false;
  private paths = true;
  private selected = 0;
  private preview = false;
  private offset = 0;
  private scanning = false;
  private progress = "";
  private disposed = false;
  private error = false;
  get focused() {
    return this.input.focused;
  }
  set focused(value: boolean) {
    this.input.focused = value;
  }
  constructor(
    private readonly menu: SessionMenu,
    private readonly rows: () => number,
    private readonly refresh: () => void,
  ) {
    this.all = menu.items.map((row) => ({ ...row, allMessagesText: "" }));
    this.input.setValue(menu.query);
    this.filter(menu.query ? undefined : menu.current);
  }
  invalidate() {
    this.input.invalidate();
  }
  dispose() {
    this.disposed = true;
    this.reads.clear();
  }
  private filter(keep?: string) {
    const query = this.input.getValue();
    this.error = !!parseSearchQuery(query).error;
    this.matches = filterAndSortSessions(this.all, query, this.sort, this.named ? "named" : "all");
    this.selected = Math.max(
      0,
      this.matches.findIndex((row) => row.id === keep),
    );
    this.offset = 0;
  }
  private load(row: SessionInfo) {
    let read = this.reads.get(row.id);
    if (!read) {
      read = this.menu.get(row.id).then((snapshot) =>
        snapshot.messages
          .flatMap((message) => {
            if (message.role !== "user" && message.role !== "assistant") return [];
            const text = safeText(messageText(message.parts)).trim();
            return text ? [(message.role === "user" ? "› 你  " : "● Baymax  ") + text] : [];
          })
          .join("\n\n"),
      );
      this.reads.set(row.id, read);
      void read.catch(() => this.reads.delete(row.id));
    }
    return read;
  }
  private async scan() {
    if (this.scanning) return;
    this.scanning = true;
    let failed = 0;
    for (const [i, row] of this.all.entries()) {
      if (this.disposed) return;
      this.progress = "正文 " + (i + 1) + "/" + this.all.length;
      this.refresh();
      try {
        row.allMessagesText = await this.load(row);
      } catch {
        failed++;
      }
    }
    if (this.disposed) return;
    this.progress = failed ? "正文检索失败 " + failed + " 项" : "含正文";
    this.scanning = false;
    this.filter(this.matches[this.selected]?.id);
    this.refresh();
  }
  private async show(row: SessionInfo) {
    const text = await this.load(row).catch(() => "会话读取失败");
    if (!this.disposed && this.preview && row === this.matches[this.selected]) {
      this.previewText = text || "尚无消息";
      this.offset = Number.MAX_SAFE_INTEGER;
      this.refresh();
    }
  }
  private get available() {
    return Math.max(1, this.rows() - 9);
  }
  private get page() {
    return Math.max(1, Math.floor(this.available / (this.paths ? 2 : 1)));
  }
  handleInput(data: string) {
    const row = this.matches[this.selected];
    if (matchesKey(data, "escape")) {
      if (this.preview) this.preview = false;
      else this.menu.cancel?.();
      return;
    }
    if (matchesKey(data, "enter")) {
      if (row) this.menu.choose(row.id);
      return;
    }
    if (matchesKey(data, "tab")) {
      this.previewText = "正在预览…";
      this.preview = !!row && !this.preview;
      this.offset = 0;
      if (row && this.preview) void this.show(row);
      return;
    }
    const kb = getKeybindings();
    const direction = kb.matches(data, "tui.select.up") ? -1 : kb.matches(data, "tui.select.down") ? 1 : 0;
    if (this.preview) {
      const next = getSelectPageIndex(kb, data, this.offset, Number.MAX_SAFE_INTEGER, this.available);
      this.offset = Math.max(0, next ?? this.offset + direction);
      return;
    }
    const page = getSelectPageIndex(kb, data, this.selected, this.matches.length, this.page);
    if (page !== undefined || direction) {
      if (this.matches.length)
        this.selected = page ?? (this.selected + direction + this.matches.length) % this.matches.length;
      return;
    }
    if (matchesKey(data, "ctrl+f")) {
      void this.scan();
      return;
    }
    if (matchesKey(data, "ctrl+p")) {
      this.paths = !this.paths;
      return;
    }
    if (matchesKey(data, "ctrl+s")) this.sort = this.sort === "recent" ? "relevance" : "recent";
    else if (matchesKey(data, "ctrl+n")) this.named = !this.named;
    else {
      const before = this.input.getValue();
      this.input.handleInput(data);
      if (before !== this.input.getValue()) this.filter();
      return;
    }
    this.filter(row?.id);
  }
  render(width: number) {
    const fit = (line: string) => truncateToWidth(line, width, "…");
    const row = this.matches[this.selected];
    const heading = muted(
      fit(
        [
          this.sort === "recent" ? "最近" : "相关度",
          this.named ? "已命名" : "全部",
          this.progress,
          (row ? this.selected + 1 : 0) + "/" + this.matches.length,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    const lines = [...this.input.render(width), heading];
    if (!row) return [...lines, warning(fit(this.error ? "正则表达式无效" : "没有匹配的会话"))];
    if (this.preview) {
      const body = this.previewText;
      const wrapped = wrapTextWithAnsi(body, width);
      this.offset = Math.min(this.offset, Math.max(0, wrapped.length - this.available));
      return [
        ...lines,
        accent(fit("预览  " + safeText(row.title).replace(/\s+/g, " "))),
        ...wrapped.slice(this.offset, this.offset + this.available),
      ];
    }
    const start = Math.max(0, Math.min(this.selected - Math.floor(this.page / 2), this.matches.length - this.page));
    for (const item of this.matches.slice(start, start + this.page)) {
      const active = item === row;
      const label = fit(
        (active ? "→ " : "  ") +
          (item.id === this.menu.current ? "✓ " : "") +
          safeText(item.title || "未命名会话").replace(/\s+/g, " "),
      );
      lines.push(active ? accent(label) : label);
      if (this.paths)
        lines.push(
          muted(
            fit(
              "  " +
                safeText(item.updatedAt.slice(0, 16).replace("T", " ") + "  " + item.workspace).replace(/\s+/g, " "),
            ),
          ),
        );
    }
    lines.push(muted(fit(row.id)));
    return lines;
  }
  private previewText = "";
  get hint() {
    return this.preview
      ? "↑↓ 或翻页浏览   Tab 返回   Enter 加入"
      : "Tab 预览   Enter 加入   Esc 返回\nCtrl+F 搜正文   Ctrl+S 排序   Ctrl+P 路径   Ctrl+N 已命名";
  }
}
