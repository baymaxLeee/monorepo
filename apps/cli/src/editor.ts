import { Loader, Editor, isKeyRepeat, matchesKey, truncateToWidth, visibleWidth } from "#tui";

import { draftParts, fileToken, imageLabel, isImage, pastedPaths } from "./composer";
import { safeText } from "./output";
import { accent, muted } from "./theme";

class Indicator extends Loader {
  renderInBorder(width: number, elapsed: string): string {
    const line = super.render(width + 2)[1] ?? "";
    const label = line.trim();
    return elapsed && visibleWidth(label) + 1 + elapsed.length <= width
      ? label + " " + muted(elapsed)
      : truncateToWidth(label, width, "");
  }

  renderSpinnerInBorder(width: number): string {
    return truncateToWidth(this.getRenderedIndicator(), width, "");
  }
}
export class MessageEditor extends Editor {
  private workingStatusIndicator?: Indicator;
  private startedAt?: number;
  private waitingTick?: NodeJS.Timeout;

  get elapsed() {
    if (!this.status || this.startedAt === undefined) return "";
    const seconds = Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
    const pad = (n: number) => String(n).padStart(2, "0");
    const minutes = Math.floor(seconds / 60);
    return (
      (minutes < 60 ? String(minutes) : Math.floor(minutes / 60) + ":" + pad(minutes % 60)) + ":" + pad(seconds % 60)
    );
  }

  setTurnStart(startedAt?: number) {
    this.startedAt = startedAt;
    this.syncWaitingTick();
  }

  private syncWaitingTick() {
    // The running spinner already drives redraws. A parked Turn has a static indicator.
    clearInterval(this.waitingTick);
    this.waitingTick =
      this.status === "waiting" && this.startedAt !== undefined
        ? setInterval(() => this.tui.requestRender(), 1000).unref()
        : undefined;
  }
  bindScreen(screen: ConstructorParameters<typeof Editor>[0]) {
    this.tui = screen;
    this.setStatus(screen, this.status);
  }
  private status?: "running" | "waiting";

  setStatus(ui: ConstructorParameters<typeof Editor>[0], status: "running" | "waiting" | undefined) {
    this.status = status;
    this.syncWaitingTick();
    this.workingStatusIndicator?.stop();
    this.workingStatusIndicator = status
      ? new Indicator(
          ui,
          accent,
          muted,
          status === "running" ? "运行中" : "等待处理",
          status === "waiting" ? { frames: ["?"] } : undefined,
        )
      : undefined;
  }
  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    if (!this.workingStatusIndicator || width <= 0) {
      return super.renderTopBorder(width, hiddenLineCount);
    }

    let status = this.workingStatusIndicator.renderInBorder(Math.max(1, width - 5), this.elapsed);
    let statusWidth = visibleWidth(status);
    if (statusWidth === 0) return super.renderTopBorder(width, hiddenLineCount);

    const overflowLabel = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} 行 ` : undefined;
    const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
    const overflowStart = Math.floor((width - overflowLabelWidth) / 2);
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

  placeholder = "输入消息，或拖入文件";
  onPaste?: () => void;
  private readonly images = new Set<string>();

  override handleInput(data: string) {
    if (matchesKey(data, "ctrl+v") || matchesKey(data, "super+v")) {
      if (!isKeyRepeat(data)) this.onPaste?.();
      return;
    }
    if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
      this.paste(data.slice(6, -6));
      return;
    }
    super.handleInput(data);
  }

  constructor(...args: ConstructorParameters<typeof Editor>) {
    super(...args);
    // History and rejected submissions store expanded text. Restore each
    // file at the editor's text-loading boundary, preserving history position.
    const load = this["setTextInternal"].bind(this);
    this["setTextInternal"] = (text: string, position: "start" | "end") => {
      let parts;
      try {
        parts = text.includes("@") ? draftParts(text) : [];
      } catch {
        // Invalid drafts remain editable, including too many attachments.
        return load(text, position);
      }
      if (parts.some((part) => part.type === "file" && isImage(part.path))) {
        text = parts
          .map((part, index) => {
            if (part.type === "text") {
              const left = parts[index - 1],
                right = parts[index + 1];
              // The token carries one separator on either side when expanded.
              let value = part.text;
              if (left?.type === "file" && isImage(left.path)) value = value.replace(/^ /, "");
              if (right?.type === "file" && isImage(right.path)) value = value.replace(/ $/, "");
              return value;
            }
            return isImage(part.path) ? this.image(part.path, text) : fileToken(part.path);
          })
          .join("");
      }
      load(text, position);
    };
  }

  // Use the editor's own marker registry so movement, wrapping, deletion and
  // undo all see one element. Only short markers are used for images. Long
  // text pastes retain their line/character suffix and their original behavior.
  private image(path: string, existing: string) {
    const token = " " + fileToken(path) + " ";
    this.images.add(token);
    // Do not bind literal examples inside a previous (possibly folded) paste.
    let id = ++this["pasteCounter"];
    while (existing.includes("[paste #" + id)) id = ++this["pasteCounter"];
    this["pastes"].set(id, token);
    return "[paste #" + id + "]";
  }

  override getExpandedText() {
    // A range deletion (Ctrl+U, Ctrl+K or forward Delete) can bypass
    // marker backspace. Only elements still in the draft can attach a file.
    const raw = this.getText();
    const saved = this["historyDraft"]?.lines.join("\n");
    const registry: Map<number, string> = this["pastes"];
    for (const [id, token] of registry) {
      if (!this.images.has(token)) continue;
      const marker = "[paste #" + id + "]";
      if (!raw.includes(marker) && !saved?.includes(marker)) registry.delete(id);
    }
    return super.getExpandedText();
  }

  override addToHistory(text: string) {
    this.images.clear();
    super.addToHistory(text);
  }

  insertFiles(paths: string[]) {
    const existing = this.getExpandedText();
    const { line, col } = this.getCursor();
    const row = this.getLines()[line] ?? "";
    let text = "";
    for (const path of paths) {
      if (isImage(path)) {
        text += this.image(path, existing);
      } else {
        const before = text || row.slice(0, col);
        if (before && !/\s$/.test(before)) text += " ";
        text += fileToken(path) + " ";
      }
    }
    this.insertTextAtCursor(text);
  }

  paste(value: string) {
    const text = safeText(value.replace(/\r\n?/g, "\n"));
    const paths = pastedPaths(text);
    if (paths) this.insertFiles(paths);
    else super.handleInput("\x1b[200~" + text + "\x1b[201~");
  }

  override render(width: number) {
    this.setPaddingX(width < 26 ? 1 : 2);
    const labels = new Map<string, string>();
    for (const [marker, id] of this.getText().matchAll(/\[paste #(\d+)\]/g)) {
      if (this.images.has(this["pastes"].get(Number(id)))) {
        labels.set(marker, imageLabel(labels.size + 1).padEnd(marker.length));
      }
    }
    const rows = super
      .render(width)
      .map((row) =>
        row.replace(/\[paste #\d+\]/g, (marker) => (labels.has(marker) ? accent(labels.get(marker)!) : marker)),
      );
    // Keep the editor's cursor, IME position and scroll indicators intact.
    if (width > 2 && rows[1]?.startsWith(" ")) {
      rows[1] = accent("›") + rows[1].slice(1);
      if (!this.getText()) {
        const cursor = rows[1].trimEnd();
        rows[1] = cursor + muted(truncateToWidth(this.placeholder, width - visibleWidth(cursor), "…"));
      }
    }
    return rows;
  }
}
