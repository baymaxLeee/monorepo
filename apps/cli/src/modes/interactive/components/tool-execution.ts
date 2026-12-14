import { Box, type Component, Container, MouseRegion, Spacer, Text, type TUI } from "#tui";

import {
  formatToolCallWithArgs,
  type ToolRenderContext,
  type ToolRenderers,
  type ToolResult,
} from "../../../core/tools/render-utils.ts";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";
const FALLBACK_PREVIEW_LINES = 10;
export class ToolExecutionComponent extends Container {
  private contentBox: Box;
  private callRendererComponent?: Component;
  private resultRendererComponent?: Component;
  private readonly rendererState: Record<string, unknown> = {};
  private expanded = false;
  private isPartial = true;
  private argsComplete = false;
  private argsPending = false;
  private result?: ToolResult;
  constructor(
    private readonly toolName: string,
    private args: unknown,
    private readonly toolDefinition: ToolRenderers | undefined,
    private readonly ui: Pick<TUI, "requestRender">,
    private readonly cwd: string,
    outputPad = 1,
  ) {
    super();
    this.addChild(new Spacer(1));
    this.contentBox = new Box(outputPad, 0, (text: string) => theme.bg("toolPendingBg", text));
    this.addChild(this.contentBox);
    this.updateDisplay();
  }
  setOutputPad(outputPad: number): void {
    this.contentBox.setPaddingX(outputPad);
  }
  private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
    return {
      args: this.args,
      state: this.rendererState,
      lastComponent,
      cwd: this.cwd,
      argsComplete: this.argsComplete,
      isPartial: this.isPartial,
      expanded: this.expanded,
      isError: this.result?.isError ?? false,
      durationMs: this.result?.durationMs,
    };
  }
  private createCallFallback(): Component {
    return new Text(formatToolCallWithArgs(this.toolName, this.args, theme, this.expanded), 0, 0);
  }

  private createResultFallback(): Component | undefined {
    const output = this.result?.text;
    if (!output) {
      return undefined;
    }

    const lines = output.split("\n");
    const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
    const remaining = lines.length - displayLines.length;
    let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
    if (remaining > 0) {
      text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
    }
    return new Text(text, 0, 0);
  }

  private createResultRegion(component: Component): MouseRegion {
    return new MouseRegion(component, (event) => {
      if (!this.result || event.type !== "click" || event.button !== "left") return undefined;
      this.setExpanded(!this.expanded);
      return { handled: true };
    });
  }

  /**
   * Show new partial arguments. Applied at the next render, so a call streaming many argument deltas between two
   * frames runs its renderer once per frame, not once per delta.
   */
  updateArgs(args: unknown): void {
    this.args = args;
    this.argsPending = true;
    this.ui.requestRender();
  }

  setArgsComplete(): void {
    this.argsComplete = true;
    this.updateDisplay();
    this.ui.requestRender();
  }

  updateResult(result: ToolResult, isPartial = false): void {
    this.result = result;
    this.isPartial = isPartial;
    this.updateDisplay();
  }
  stop(status: "failed" | "cancelled") {
    if (!this.isPartial) return;
    const reason = status === "failed" ? "Failed" : "Cancelled";
    this.updateResult({ ...this.result, text: [this.result?.text, reason].filter(Boolean).join("\n"), isError: true });
  }
  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    this.updateDisplay();
  }

  override invalidate(): void {
    super.invalidate();
    this.updateDisplay();
  }

  override render(width: number): readonly string[] {
    if (this.argsPending) this.updateDisplay();
    return super.render(width);
  }
  private updateDisplay(): void {
    this.argsPending = false;
    const bgFn = this.isPartial
      ? (text: string) => theme.bg("toolPendingBg", text)
      : this.result?.isError
        ? (text: string) => theme.bg("toolErrorBg", text)
        : (text: string) => theme.bg("toolSuccessBg", text);

    const renderContainer = this.contentBox;
    renderContainer.setBgFn(bgFn);
    renderContainer.clear();
    const callRenderer = this.toolDefinition?.renderCall;
    if (!callRenderer) {
      renderContainer.addChild(this.createResultRegion(this.createCallFallback()));
    } else {
      try {
        const component = callRenderer(this.args, theme, this.getRenderContext(this.callRendererComponent));
        this.callRendererComponent = component;
        renderContainer.addChild(this.createResultRegion(component));
      } catch {
        this.callRendererComponent = undefined;
        renderContainer.addChild(this.createResultRegion(this.createCallFallback()));
      }
    }

    if (this.result) {
      const resultRenderer = this.toolDefinition?.renderResult;
      if (!resultRenderer) {
        const component = this.createResultFallback();
        if (component) {
          renderContainer.addChild(this.createResultRegion(component));
        }
      } else {
        try {
          const component = resultRenderer(
            this.result,
            { expanded: this.expanded, isPartial: this.isPartial },
            theme,
            this.getRenderContext(this.resultRendererComponent),
          );
          this.resultRendererComponent = component;
          renderContainer.addChild(this.createResultRegion(component));
        } catch {
          this.resultRendererComponent = undefined;
          const component = this.createResultFallback();
          if (component) {
            renderContainer.addChild(this.createResultRegion(component));
          }
        }
      }
    }
  }
}
