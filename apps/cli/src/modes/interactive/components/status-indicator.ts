import { Loader, type TUI, truncateToWidth, visibleWidth } from "#tui";

import { formatToolDuration } from "../../../core/tools/render-utils.ts";
import { muted, theme } from "../theme/theme.ts";
import { keyText } from "./keybinding-hints.ts";

export type StatusIndicatorKind = "working" | "retry" | "compaction";

export class StatusIndicator extends Loader {
  readonly kind: StatusIndicatorKind;

  constructor(
    kind: StatusIndicatorKind,
    ui: TUI,
    spinnerColorFn: (str: string) => string,
    messageColorFn: (str: string) => string,
    message: string,
  ) {
    super(ui, spinnerColorFn, messageColorFn, message);
    this.kind = kind;
  }

  renderInBorder(width: number): string {
    const line = super.render(width + 2)[1] ?? "";
    return truncateToWidth(line.startsWith(" ") ? line.slice(1).trimEnd() : line.trimEnd(), width, "");
  }

  renderSpinnerInBorder(width: number): string {
    return truncateToWidth(this.getRenderedIndicator(), width, "");
  }

  dispose(): void {
    this.stop();
  }
}

export class WorkingStatusIndicator extends StatusIndicator {
  constructor(
    ui: TUI,
    message: string,
    colorFn?: (text: string) => string,
    private readonly getTurnStart?: () => number | undefined,
  ) {
    super(
      "working",
      ui,
      colorFn ?? ((text) => theme.fg("accent", text)),
      colorFn ?? ((text) => theme.fg("muted", text)),
      message,
    );
  }

  // The running spinner already drives redraws, even when the host is silent.
  private get elapsed(): string {
    const startedAt = this.getTurnStart?.();
    if (startedAt === undefined) return "";
    const ms = Math.max(0, Date.now() - startedAt);
    return ms < 60_000 ? Math.floor(ms / 1000) + "s" : formatToolDuration(ms);
  }

  override renderInBorder(width: number): string {
    const label = super.renderInBorder(width);
    const elapsed = this.elapsed;
    const key = keyText("app.interrupt").replace(/^escape$/, "esc");
    const hint = muted(` (${elapsed ? elapsed + " • " : ""}${theme.bold(key)} to interrupt)`);
    if (key && visibleWidth(label + hint) <= width) return label + hint;
    if (!elapsed) return label;
    const timed = label + muted(` (${elapsed})`);
    if (visibleWidth(timed) <= width) return timed;
    const compact = this.getRenderedIndicator() + muted(" " + elapsed);
    return visibleWidth(compact) <= width ? compact : this.renderSpinnerInBorder(width);
  }
}

function cancelHint() {
  const key = keyText("app.interrupt");
  return key ? " (" + key + " to cancel)" : "";
}

export class RetryStatusIndicator extends StatusIndicator {
  constructor(ui: TUI, attempt: number, maxAttempts: number) {
    super(
      "retry",
      ui,
      (spinner) => theme.fg("warning", spinner),
      (text) => theme.fg("muted", text),
      `Retrying (${attempt}/${maxAttempts})...${cancelHint()}`,
    );
  }
}

export class CompactionStatusIndicator extends StatusIndicator {
  constructor(ui: TUI, colorFn?: (text: string) => string) {
    const label = "Compacting context..." + cancelHint();
    super(
      "compaction",
      ui,
      colorFn ?? ((spinner) => theme.fg("accent", spinner)),
      colorFn ?? ((text) => theme.fg("muted", text)),
      label,
    );
  }
}
