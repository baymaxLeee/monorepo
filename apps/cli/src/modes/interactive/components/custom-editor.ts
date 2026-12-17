import { Editor, type EditorOptions, type EditorTheme, type TUI, type TuiMouseEvent, visibleWidth } from "#tui";
import type { KeybindingsManager } from "#tui";

import type { AppKeybinding } from "../../../core/keybindings.ts";
import { EditorAttachments } from "../editor-attachments.ts";
import { accent } from "../theme/theme.ts";
import type { StatusIndicator } from "./status-indicator.ts";

const PROMPT_WIDTH = 2;

export type CustomEditorOptions = EditorOptions & {
  /** Render working status in the editor's top border. */
  embedWorkingStatus?: boolean;
};

/**
 * Custom editor that handles app-level keybindings.
 */
export class CustomEditor extends Editor {
  readonly attachments = new EditorAttachments();
  private snapCursor() {
    const { line, col } = this.getCursor();
    const range = this.attachments
      .entries(this.getLines()[line] ?? "")
      .find(({ start, end }) => col > start && col < end);
    if (!range) return;
    const left = col - range.start < range.end - col;
    const steps = left ? col - range.start : range.end - col;
    for (let i = 0; i < steps; i++) super.handleInput(left ? "\x1b[D" : "\x1b[C");
  }

  override handleMouse(event: TuiMouseEvent) {
    const result = super.handleMouse(event);
    if (result && this.attachments.active) this.snapCursor();
    return result;
  }

  private edit(data: string) {
    if (!this.attachments.active) return super.handleInput(data);
    const backwards =
      this.keybindings.matches(data, "tui.editor.cursorLeft") ||
      this.keybindings.matches(data, "tui.editor.deleteCharBackward");
    const forwards =
      this.keybindings.matches(data, "tui.editor.cursorRight") ||
      this.keybindings.matches(data, "tui.editor.deleteCharForward");
    if (backwards || forwards) {
      const { line, col } = this.getCursor();
      const element = this.attachments
        .entries(this.getLines()[line] ?? "")
        .find(({ start, end }) => (backwards ? col === end : col === start));
      if (element) {
        for (let i = 0; i < element.id.length; i++) super.handleInput(data);
        return;
      }
    }
    super.handleInput(data);
    if (this.keybindings.matches(data, "tui.editor.undo")) {
      for (let i = 1; i < this.attachments.width; i++) {
        const cursor = this.getCursor();
        if (!this.attachments.partial(this.getLines()[cursor.line] ?? "", cursor.col)) break;
        super.handleInput(data);
      }
    }
    this.snapCursor();
  }

  private keybindings: KeybindingsManager;
  private workingStatusIndicator: StatusIndicator | undefined;
  public readonly embedWorkingStatus: boolean;
  public actionHandlers: Map<AppKeybinding, () => void> = new Map();

  // Special handlers that can be dynamically replaced
  public onEscape?: () => void;
  public onCtrlD?: () => void;
  public onPasteImage?: () => void;
  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, options?: CustomEditorOptions) {
    super(tui, theme, { ...options, paddingX: PROMPT_WIDTH + (options?.paddingX ?? 0) });
    this.keybindings = keybindings;
    this.embedWorkingStatus = options?.embedWorkingStatus ?? false;
  }

  override setPaddingX(padding: number): void {
    super.setPaddingX(PROMPT_WIDTH + padding);
  }

  override getPaddingX(): number {
    return super.getPaddingX() - PROMPT_WIDTH;
  }

  get textInset(): number {
    return super.getPaddingX();
  }

  override render(width: number): string[] {
    // Use the editor's own padding so wrapping, mouse hits and IME placement share one layout.
    const rows = super.render(width);
    if (this.attachments.active) this.attachments.decorate(rows, this.getText());
    if (width > 2 && rows[1]?.startsWith(" ")) rows[1] = accent(">") + rows[1].slice(1);
    return rows;
  }

  setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
    this.workingStatusIndicator = indicator;
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    if (!this.embedWorkingStatus || !this.workingStatusIndicator || width <= 0) {
      return super.renderTopBorder(width, hiddenLineCount);
    }

    const overflowLabel = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : undefined;
    const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
    const overflowStart = Math.floor((width - overflowLabelWidth) / 2);
    const available = overflowLabel ? overflowStart : width;
    let status = this.workingStatusIndicator.renderInBorder(Math.max(1, available - 5));
    let statusWidth = visibleWidth(status);
    if (statusWidth === 0) return super.renderTopBorder(width, hiddenLineCount);

    const canFitOverflow = () =>
      overflowLabel !== undefined && overflowLabelWidth + 2 <= width && overflowStart - (3 + statusWidth + 1) >= 1;

    if (overflowLabel && !canFitOverflow()) {
      status = this.workingStatusIndicator.renderSpinnerInBorder(width);
      statusWidth = visibleWidth(status);
    }

    if (canFitOverflow()) {
      const leftBlockWidth = 3 + statusWidth + 1;
      return (
        this.borderColor("── ") +
        status +
        this.borderColor(
          ` ${"─".repeat(overflowStart - leftBlockWidth)}${overflowLabel}${"─".repeat(width - overflowStart - overflowLabelWidth)}`,
        )
      );
    }

    if (width >= statusWidth + 5) {
      return this.borderColor("── ") + status + this.borderColor(` ${"─".repeat(width - statusWidth - 4)}`);
    }

    status = this.workingStatusIndicator.renderSpinnerInBorder(width);
    statusWidth = visibleWidth(status);
    const prefixWidth = Math.min(3, Math.max(0, width - statusWidth));
    return (
      this.borderColor("─".repeat(prefixWidth)) +
      status +
      this.borderColor("─".repeat(Math.max(0, width - prefixWidth - statusWidth)))
    );
  }

  /**
   * Register a handler for an app action.
   */
  onAction(action: AppKeybinding, handler: () => void): void {
    this.actionHandlers.set(action, handler);
  }

  handleInput(data: string): void {
    // Selection page keys move an open autocomplete menu before app actions run.
    // This lets users bind Ctrl+V even though it pastes images by default.
    if (
      this.isShowingAutocomplete() &&
      (this.keybindings.matches(data, "tui.select.pageUp") || this.keybindings.matches(data, "tui.select.pageDown"))
    ) {
      super.handleInput(data);
      return;
    }

    // Check for clipboard paste keybinding
    if (this.keybindings.matches(data, "app.clipboard.pasteImage")) {
      this.onPasteImage?.();
      return;
    }

    // Check app keybindings first

    // Escape/interrupt - only if autocomplete is NOT active
    if (this.keybindings.matches(data, "app.interrupt")) {
      if (!this.isShowingAutocomplete()) {
        // Use dynamic onEscape if set, otherwise registered handler
        const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
        if (handler) {
          handler();
          return;
        }
      }
      // Let parent handle escape for autocomplete cancellation
      super.handleInput(data);
      return;
    }

    // Exit (Ctrl+D) - only when editor is empty
    if (this.keybindings.matches(data, "app.exit")) {
      if (this.getText().length === 0) {
        const handler = this.onCtrlD ?? this.actionHandlers.get("app.exit");
        if (handler) handler();
        return;
      }
      // Fall through to editor handling for delete-char-forward when not empty
    }

    // Explicit history bindings take precedence over app actions while the editor is focused.
    // This lets users bind Ctrl+P even though it cycles models by default.
    if (
      this.keybindings.matches(data, "tui.editor.historyPrevious") ||
      this.keybindings.matches(data, "tui.editor.historyNext")
    ) {
      super.handleInput(data);
      return;
    }

    // Follow-up submit (Alt+Enter) - apply the selected autocomplete suggestion just like Enter does
    const followUpHandler = this.actionHandlers.get("app.message.followUp");
    if (followUpHandler && this.keybindings.matches(data, "app.message.followUp")) {
      if (this.confirmAutocomplete() === "applied") {
        return;
      }
      followUpHandler();
      return;
    }

    // Check all other app actions
    for (const [action, handler] of this.actionHandlers) {
      if (
        action !== "app.interrupt" &&
        action !== "app.exit" &&
        action !== "app.message.followUp" &&
        this.keybindings.matches(data, action)
      ) {
        handler();
        return;
      }
    }

    this.edit(data);
  }
}
