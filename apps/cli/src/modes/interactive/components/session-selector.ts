import type { LocalSessionSnapshot, LocalSessionSummary } from "@repo/runtime-local/bridge";

import {
  type Component,
  Container,
  type Focusable,
  getKeybindings,
  Input,
  Spacer,
  truncateToWidth,
  visibleWidth,
} from "#tui";

import { messageText, safeText } from "../../../core/messages.ts";
import { shortenPath } from "../../../core/tools/render-utils.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { filterAndSortSessions, type SessionInfo, type NameFilter, type SortMode } from "./session-selector-search.ts";

type SessionScope = "current" | "all";

function formatSessionDate(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return "now";
  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo`;
  return `${Math.floor(diffDays / 365)}y`;
}

export interface SessionMenu {
  items: LocalSessionSummary[];
  current?: string;
  query: string;
  get(id: string): Promise<Pick<LocalSessionSnapshot, "messages">>;
  remove(id: string): Promise<void>;
  choose(id: string): void;
  cancel?(): void;
}
class SessionSelectorHeader implements Component {
  private scope: SessionScope;
  private sortMode: SortMode;
  private nameFilter: NameFilter;
  private requestRender: () => void;
  private loading = false;
  private loadProgress: { loaded: number; total: number } | null = null;
  private showPath = false;
  private confirmingDeleteId: string | null = null;
  private statusMessage: { type: "info" | "error"; message: string } | null = null;
  private statusTimeout: ReturnType<typeof setTimeout> | null = null;

  constructor(scope: SessionScope, sortMode: SortMode, nameFilter: NameFilter, requestRender: () => void) {
    this.scope = scope;
    this.sortMode = sortMode;
    this.nameFilter = nameFilter;
    this.requestRender = requestRender;
  }

  setScope(scope: SessionScope): void {
    this.scope = scope;
  }

  setSortMode(sortMode: SortMode): void {
    this.sortMode = sortMode;
  }

  setNameFilter(nameFilter: NameFilter): void {
    this.nameFilter = nameFilter;
  }

  setLoading(loading: boolean): void {
    this.loading = loading;
    // Progress is scoped to the current load; clear whenever the loading state is set
    this.loadProgress = null;
  }

  setProgress(loaded: number, total: number): void {
    this.loadProgress = { loaded, total };
  }

  setShowPath(showPath: boolean): void {
    this.showPath = showPath;
  }

  setConfirmingDeleteId(id: string | null): void {
    this.confirmingDeleteId = id;
  }

  private clearStatusTimeout(): void {
    if (!this.statusTimeout) return;
    clearTimeout(this.statusTimeout);
    this.statusTimeout = null;
  }

  setStatusMessage(msg: { type: "info" | "error"; message: string } | null, autoHideMs?: number): void {
    this.clearStatusTimeout();
    this.statusMessage = msg;
    if (!msg || !autoHideMs) return;

    this.statusTimeout = setTimeout(() => {
      this.statusMessage = null;
      this.statusTimeout = null;
      this.requestRender();
    }, autoHideMs);
  }

  dispose() {
    this.clearStatusTimeout();
  }
  invalidate(): void {}

  render(width: number): string[] {
    const title = this.scope === "current" ? "Resume Session (Current Folder)" : "Resume Session (All)";
    const leftText = theme.bold(title);

    const sortLabel = this.sortMode === "recent" ? "Recent" : "Fuzzy";
    const sortText = theme.fg("muted", "Sort: ") + theme.fg("accent", sortLabel);

    const nameLabel = this.nameFilter === "all" ? "All" : "Named";
    const nameText = theme.fg("muted", "Name: ") + theme.fg("accent", nameLabel);

    let scopeText: string;
    if (this.loading) {
      const progressText = this.loadProgress ? `${this.loadProgress.loaded}/${this.loadProgress.total}` : "...";
      scopeText = `${theme.fg("muted", "○ Current Folder | ")}${theme.fg("accent", `Loading ${progressText}`)}`;
    } else if (this.scope === "current") {
      scopeText = `${theme.fg("accent", "◉ Current Folder")}${theme.fg("muted", " | ○ All")}`;
    } else {
      scopeText = `${theme.fg("muted", "○ Current Folder | ")}${theme.fg("accent", "◉ All")}`;
    }

    const rightText = truncateToWidth(`${scopeText}  ${nameText}  ${sortText}`, width, "");
    const availableLeft = Math.max(0, width - visibleWidth(rightText) - 1);
    const left = truncateToWidth(leftText, availableLeft, "");
    const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(rightText));

    // Build hint lines - changes based on state (all branches truncate to width)
    let hintLine1: string;
    let hintLine2: string;
    if (this.confirmingDeleteId !== null) {
      const confirmHint = `Delete session? ${keyHint("tui.select.confirm", "confirm")} · ${keyHint("tui.select.cancel", "cancel")}`;
      hintLine1 = theme.fg("error", truncateToWidth(confirmHint, width, "…"));
      hintLine2 = theme.fg(
        "error",
        truncateToWidth("Stops this session and permanently removes its history and attachments.", width, "…"),
      );
    } else if (this.statusMessage) {
      const color = this.statusMessage.type === "error" ? "error" : "accent";
      hintLine1 = theme.fg(color, truncateToWidth(this.statusMessage.message, width, "…"));
      hintLine2 = "";
    } else {
      const pathState = this.showPath ? "(on)" : "(off)";
      const sep = theme.fg("muted", " · ");
      const hint1 = keyHint("tui.input.tab", "scope") + sep + theme.fg("muted", 're:<pattern> regex · "phrase" exact');
      const hint2Parts = [
        keyHint("app.session.toggleSort", "sort"),
        keyHint("app.session.toggleNamedFilter", "named"),
        keyHint("app.session.delete", "delete"),
        keyHint("app.session.togglePath", `path ${pathState}`),
      ];
      const hint2 = hint2Parts.join(sep);
      hintLine1 = truncateToWidth(hint1, width, "…");
      hintLine2 = truncateToWidth(hint2, width, "…");
    }

    return [`${left}${" ".repeat(spacing)}${rightText}`, hintLine1, hintLine2];
  }
}
class SessionList implements Component, Focusable {
  public getSelectedSessionId(): string | undefined {
    const selected = this.filteredSessions[this.selectedIndex];
    return selected?.id;
  }
  private allSessions: SessionInfo[] = [];
  private filteredSessions: SessionInfo[] = [];
  private selectedIndex: number = 0;
  private selectionTouched = false;
  // Session to select once it appears, while a progressive reload has not yet delivered it
  private pendingSelectedId?: string;
  private searchInput: Input;
  private showCwd = false;
  private sortMode: SortMode = "relevance";
  private nameFilter: NameFilter = "all";

  private showPath = false;
  private confirmingDeleteId: string | null = null;
  public onDeleteConfirmationChange?: (id: string | null) => void;
  public onDeleteSession?: (sessionId: string) => Promise<void>;
  public onError?: (message: string) => void;
  public onSelect?: (sessionId: string) => void;
  public onCancel?: () => void;
  public onToggleScope?: () => void;
  public onToggleSort?: () => void;
  public onToggleNameFilter?: () => void;
  public onTogglePath?: (showPath: boolean) => void;
  private maxVisible: number = 10; // Max sessions visible (one line each)

  // Focusable implementation - propagate to searchInput for IME cursor positioning
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  constructor(
    private readonly currentSessionId: string | undefined,
    query: string,
  ) {
    this.searchInput = new Input();
    this.searchInput.setValue(query);
  }
  get query() {
    return this.searchInput.getValue();
  }
  setSortMode(sortMode: SortMode): void {
    this.sortMode = sortMode;
    this.filterSessions(this.searchInput.getValue());
  }

  setNameFilter(nameFilter: NameFilter): void {
    this.nameFilter = nameFilter;
    this.filterSessions(this.searchInput.getValue());
  }

  /**
   * @param partial true when more sessions are still loading; a selected session missing from a
   * partial list stays the selection target until it arrives
   */
  setSessions(sessions: SessionInfo[], showCwd: boolean, partial = false): void {
    const pendingId = this.selectionTouched ? this.pendingSelectedId : undefined;
    const selectedId = this.selectionTouched ? (pendingId ?? this.getSelectedSessionId()) : undefined;
    this.allSessions = sessions;
    this.showCwd = showCwd;
    this.filterSessions(this.searchInput.getValue());
    if (!this.selectionTouched) {
      this.selectedIndex = 0;
    } else if (selectedId) {
      const selectedIndex = this.filteredSessions.findIndex((node) => node.id === selectedId);
      if (selectedIndex >= 0) {
        this.selectedIndex = selectedIndex;
        this.pendingSelectedId = undefined;
      } else if (partial) {
        // The selected session may not have loaded yet: keep it as the target instead of
        // adopting whichever session the index now points to.
        this.pendingSelectedId = selectedId;
      } else {
        this.pendingSelectedId = undefined;
      }
    }
  }

  private setConfirmingDeleteId(id: string | null): void {
    this.confirmingDeleteId = id;
    this.onDeleteConfirmationChange?.(id);
  }

  private startDeleteConfirmationForSelectedSession(): void {
    const selected = this.filteredSessions[this.selectedIndex];
    if (!selected) return;

    // Prevent deleting current session
    if (selected.id === this.currentSessionId) {
      this.onError?.("Cannot delete the currently active session");
      return;
    }

    this.selectionTouched = true;
    this.setConfirmingDeleteId(selected.id);
  }

  private filterSessions(query: string): void {
    this.filteredSessions = filterAndSortSessions(this.allSessions, query, this.sortMode, this.nameFilter);
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.filteredSessions.length - 1));
  }
  invalidate(): void {}

  render(width: number): string[] {
    const lines: string[] = [];

    // Render search input
    lines.push(...this.searchInput.render(width));
    lines.push(""); // Blank line after search

    if (this.filteredSessions.length === 0) {
      let emptyMessage: string;
      if (this.nameFilter === "named") {
        const toggleKey = keyText("app.session.toggleNamedFilter");
        if (this.showCwd) {
          emptyMessage = `  No named sessions found. Press ${toggleKey} to show all.`;
        } else {
          emptyMessage = `  No named sessions in current folder. Press ${toggleKey} to show all, or ${keyText("tui.input.tab")} to view all.`;
        }
      } else if (this.showCwd) {
        // "All" scope - no sessions anywhere that match filter
        emptyMessage = "  No sessions found";
      } else {
        // "Current folder" scope - hint to try "all"
        emptyMessage = `  No sessions in current folder. Press ${keyText("tui.input.tab")} to view all.`;
      }
      lines.push(theme.fg("muted", truncateToWidth(emptyMessage, width, "…")));
      return lines;
    }

    // Calculate visible range with scrolling
    const startIndex = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filteredSessions.length - this.maxVisible),
    );
    const endIndex = Math.min(startIndex + this.maxVisible, this.filteredSessions.length);

    // Render visible sessions
    for (let i = startIndex; i < endIndex; i++) {
      const session = this.filteredSessions[i]!;
      const isSelected = i === this.selectedIndex;
      const isCurrent = session.id === this.currentSessionId;
      const isConfirmingDelete = session.id === this.confirmingDeleteId;
      const hasName = !!session.title;
      const displayText = safeText(session.title || session.id);
      const normalizedMessage = displayText.replace(/[\x00-\x1f\x7f]/g, " ").trim();
      const age = formatSessionDate(new Date(session.updatedAt));
      let rightPart = age;
      if (this.showCwd && session.workspace) rightPart = `${safeText(shortenPath(session.workspace))} ${rightPart}`;
      if (this.showPath) rightPart = `${safeText(session.id)} ${rightPart}`;
      // Cursor
      const cursor = isSelected ? theme.fg("accent", "› ") : "  ";

      // Calculate available width for message

      const rightWidth = visibleWidth(rightPart) + 2; // +2 for spacing
      const availableForMsg = width - 2 - rightWidth; // -2 for cursor

      const truncatedMsg = truncateToWidth(normalizedMessage, Math.max(10, availableForMsg), "…");

      // Style message
      let messageColor: "error" | "warning" | "accent" | null = null;
      if (isConfirmingDelete) messageColor = "error";
      else if (isCurrent) {
        messageColor = "accent";
      } else if (hasName) {
        messageColor = "warning";
      }
      let styledMsg = messageColor ? theme.fg(messageColor, truncatedMsg) : truncatedMsg;
      if (isSelected) {
        styledMsg = theme.bold(styledMsg);
      }

      // Build line
      const leftPart = cursor + styledMsg;
      const leftWidth = visibleWidth(leftPart);
      const spacing = Math.max(1, width - leftWidth - visibleWidth(rightPart));
      const styledRight = theme.fg(isConfirmingDelete ? "error" : "dim", rightPart);

      let line = leftPart + " ".repeat(spacing) + styledRight;
      if (isSelected) {
        line = theme.bg("selectedBg", line);
      }
      lines.push(truncateToWidth(line, width));
    }

    // Add scroll indicator if needed
    if (startIndex > 0 || endIndex < this.filteredSessions.length) {
      const scrollText = `  (${this.selectedIndex + 1}/${this.filteredSessions.length})`;
      const scrollInfo = theme.fg("muted", truncateToWidth(scrollText, width, ""));
      lines.push(scrollInfo);
    }

    return lines;
  }

  handleInput(keyData: string): void {
    const kb = getKeybindings();
    // Handle delete confirmation state first - intercept all keys
    if (this.confirmingDeleteId !== null) {
      if (kb.matches(keyData, "tui.select.confirm")) {
        const idToDelete = this.confirmingDeleteId;
        this.setConfirmingDeleteId(null);
        void this.onDeleteSession?.(idToDelete);
        return;
      }
      if (kb.matches(keyData, "tui.select.cancel")) {
        this.setConfirmingDeleteId(null);
        return;
      }
      // Ignore all other keys while confirming
      return;
    }

    if (kb.matches(keyData, "tui.input.tab")) {
      if (this.onToggleScope) {
        this.onToggleScope();
      }
      return;
    }

    if (kb.matches(keyData, "app.session.toggleSort")) {
      this.onToggleSort?.();
      return;
    }

    if (kb.matches(keyData, "app.session.toggleNamedFilter")) {
      this.onToggleNameFilter?.();
      return;
    }

    // Ctrl+P: toggle path display
    if (kb.matches(keyData, "app.session.togglePath")) {
      this.showPath = !this.showPath;
      this.onTogglePath?.(this.showPath);
      return;
    }

    // Ctrl+D: initiate delete confirmation (useful on terminals that don't distinguish Ctrl+Backspace from Backspace)
    if (kb.matches(keyData, "app.session.delete")) {
      this.startDeleteConfirmationForSelectedSession();
      return;
    }

    // Ctrl+Backspace: non-invasive convenience alias for delete
    // Only triggers deletion when the query is empty; otherwise it is forwarded to the input
    if (kb.matches(keyData, "app.session.deleteNoninvasive")) {
      if (this.searchInput.getValue().length > 0) {
        this.handleSearchInput(keyData);
        return;
      }

      this.startDeleteConfirmationForSelectedSession();
      return;
    }

    this.selectionTouched = true;
    this.pendingSelectedId = undefined;
    // Up arrow
    if (kb.matches(keyData, "tui.select.up")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
    }
    // Down arrow
    else if (kb.matches(keyData, "tui.select.down")) {
      this.selectedIndex = Math.min(this.filteredSessions.length - 1, this.selectedIndex + 1);
    }
    // Page up - jump up by maxVisible items
    else if (kb.matches(keyData, "tui.select.pageUp")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisible);
    }
    // Page down - jump down by maxVisible items
    else if (kb.matches(keyData, "tui.select.pageDown")) {
      this.selectedIndex = Math.min(this.filteredSessions.length - 1, this.selectedIndex + this.maxVisible);
    }
    // Enter
    else if (kb.matches(keyData, "tui.select.confirm")) {
      const selected = this.filteredSessions[this.selectedIndex];
      if (selected && this.onSelect) {
        this.onSelect(selected.id);
      }
    }
    // Escape - cancel
    else if (kb.matches(keyData, "tui.select.cancel")) {
      if (this.onCancel) {
        this.onCancel();
      }
    }
    // Pass everything else to search input
    else {
      this.handleSearchInput(keyData);
    }
  }

  /** Applies a key to the search query; a changed, non-empty query selects the top row, the best match. */
  private handleSearchInput(keyData: string): void {
    const previousQuery = this.searchInput.getValue();
    this.searchInput.handleInput(keyData);
    const query = this.searchInput.getValue();
    // Cursor keys leave the query as it is and must not move the selection.
    if (query === previousQuery) return;
    this.filterSessions(query);
    if (!query.trim()) return;
    this.selectedIndex = 0;
    // Untouched, sessions that are still loading keep the selection on the top row instead of on this session.
    this.selectionTouched = false;
    this.pendingSelectedId = undefined;
  }
}

export class SessionSelectorComponent extends Container implements Focusable {
  readonly capturesViewportInput = true;
  private readonly sessionList: SessionList;
  private readonly header: SessionSelectorHeader;
  private scope: SessionScope;
  private sortMode: SortMode = "relevance";
  private nameFilter: NameFilter = "all";
  private sessions: SessionInfo[];
  private deleting = false;
  private disposed = false;
  private readonly indexed = new Set<string>();
  private currentLoad?: AbortController;
  private _focused = false;
  get focused() {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.sessionList.focused = value;
  }
  private buildBaseLayout(content: Component) {
    this.clear();
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
    this.addChild(new Spacer(1));
    this.addChild(this.header);
    this.addChild(new Spacer(1));
    this.addChild(content);
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
  }

  constructor(
    private readonly menu: SessionMenu,
    private readonly cwd: string,
    private readonly requestRender: () => void,
  ) {
    super();
    this.sessions = menu.items.map((item) => ({ ...item, allMessagesText: "" }));
    this.scope = this.sessions.some((item) => item.workspace === cwd) ? "current" : "all";
    this.header = new SessionSelectorHeader(this.scope, this.sortMode, this.nameFilter, this.requestRender);
    this.sessionList = new SessionList(menu.current, menu.query);
    this.buildBaseLayout(this.sessionList);
    this.sessionList.onSelect = menu.choose;
    this.sessionList.onCancel = menu.cancel;
    this.sessionList.onToggleScope = () => {
      this.scope = this.scope === "current" ? "all" : "current";
      this.header.setScope(this.scope);
      this.loadScope();
    };
    this.sessionList.onDeleteConfirmationChange = (id) => {
      this.header.setConfirmingDeleteId(id);
      this.requestRender();
    };
    this.sessionList.onError = (msg) => {
      this.header.setStatusMessage({ type: "error", message: msg }, 3000);
      this.requestRender();
    };

    this.sessionList.onDeleteSession = async (id) => {
      this.deleting = true;
      this.header.setStatusMessage({ type: "info", message: "Deleting session…" });
      this.requestRender();
      try {
        await this.menu.remove(id);
        if (this.disposed) return;
        this.sessions = this.sessions.filter((session) => session.id !== id);
        this.indexed.delete(id);
        this.loadScope();
        this.header.setStatusMessage({ type: "info", message: "Session deleted" }, 2000);
      } catch (error) {
        if (this.disposed) return;
        const errorMessage = error instanceof Error ? safeText(error.message) : "Unknown error";
        this.header.setStatusMessage({ type: "error", message: `Failed to delete: ${errorMessage}` }, 3000);
      } finally {
        this.deleting = false;
        if (!this.disposed) this.requestRender();
      }
    };
    this.sessionList.onTogglePath = (showPath) => this.header.setShowPath(showPath);
    this.sessionList.onToggleSort = () => this.toggleSortMode();
    this.sessionList.onToggleNameFilter = () => this.toggleNameFilter();
    this.loadScope();
  }
  dispose() {
    this.disposed = true;
    this.header.dispose();
    this.currentLoad?.abort();
    this.currentLoad = undefined;
  }
  handleInput(data: string) {
    if (this.deleting || this.disposed) return;
    this.header.setStatusMessage(null);
    const previous = this.sessionList.query;
    this.sessionList.handleInput(data);
    const current = this.sessionList.query;
    if (Boolean(previous.trim()) !== Boolean(current.trim())) this.loadScope();
  }
  private loadScope() {
    this.currentLoad?.abort();
    this.currentLoad = undefined;
    const sessions =
      this.scope === "current" ? this.sessions.filter((item) => item.workspace === this.cwd) : this.sessions;
    this.sessionList.setSessions(sessions, this.scope === "all");
    this.header.setLoading(false);
    if (!this.sessionList.query.trim()) return;
    const remaining = sessions.filter((item) => !this.indexed.has(item.id));
    if (!remaining.length) return;
    const controller = new AbortController();
    this.currentLoad = controller;
    this.header.setLoading(true);
    void this.loadMessages(sessions, remaining, controller.signal);
  }
  private async loadMessages(sessions: SessionInfo[], remaining: SessionInfo[], signal: AbortSignal) {
    let loaded = 0;
    for (const item of remaining) {
      if (signal.aborted) return;
      try {
        const snapshot = await this.menu.get(item.id);
        if (signal.aborted) return;
        item.allMessagesText = snapshot.messages.map((message) => messageText(message.parts)).join("\n");
        this.indexed.add(item.id);
      } catch {
        // A session can be removed while the list is open. Its title remains searchable.
        if (signal.aborted) return;
      }
      this.header.setProgress(++loaded, remaining.length);
      this.sessionList.setSessions(sessions, this.scope === "all", loaded < remaining.length);
      this.requestRender();
    }
    this.header.setLoading(false);
    this.currentLoad = undefined;
    this.requestRender();
  }
  private toggleSortMode(): void {
    this.sortMode = this.sortMode === "recent" ? "relevance" : "recent";
    this.header.setSortMode(this.sortMode);
    this.sessionList.setSortMode(this.sortMode);
    this.requestRender();
  }

  private toggleNameFilter(): void {
    this.nameFilter = this.nameFilter === "all" ? "named" : "all";
    this.header.setNameFilter(this.nameFilter);
    this.sessionList.setNameFilter(this.nameFilter);
    this.requestRender();
  }
}
