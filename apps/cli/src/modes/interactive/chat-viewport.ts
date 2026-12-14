import { type Component, ScrollView, type ScrollViewScrollbar, type TuiMouseEvent, VStack } from "#tui";

export interface ChatViewportOptions {
  readonly document: Component;
  readonly onLeaveHeader?: () => void;
  readonly pendingMessages: Component;
  readonly status: Component;
  readonly editor: Component;
  readonly footer: Component;
  readonly widgetsAbove?: Component;
  readonly widgetsBelow?: Component;
  readonly scrollbar?: ScrollViewScrollbar;
  readonly scrollbarTrackStyle?: (text: string) => string;
  readonly scrollbarThumbStyle?: (text: string) => string;
}

export interface ChatViewport {
  readonly root: Component;
  readonly transcript: TranscriptScrollView;
}

// Layout dispatch visits the root last when no child handled the pointer.
class ChatLayout extends VStack {
  onLeaveHeader?: () => void;
  override handleMouse(event: TuiMouseEvent) {
    if (event.type === "move" || event.type === "press" || event.type === "wheel") this.onLeaveHeader?.();
    return undefined;
  }
}

class TranscriptScrollView extends ScrollView {
  private expansion?: TuiMouseEvent;
  private lastTop = 0;
  onLeaveHeader?: () => void;
  revealTurn(event: TuiMouseEvent) {
    this.expansion = event;
  }

  override updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void) {
    const top = this.scrollTop;
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    if (this.expansion) {
      const { screenY, y, height } = this.expansion;
      this.expansion = undefined;
      const row = screenY - y;
      // Keep the header anchored unless the following spacer and jump-to-end
      // indicator would hide the first line of the expanded process.
      const target = row + height + 2 >= viewportHeight ? Math.min(row, Math.floor(viewportHeight / 2)) : row;
      this.scrollTo(top + row - target);
    }
    if (this.lastTop !== this.scrollTop) this.onLeaveHeader?.();
    this.lastTop = this.scrollTop;
  }
}

/** Shared fullscreen transcript and fixed input-dock layout. */
export function createChatViewport(options: ChatViewportOptions): ChatViewport {
  const transcript = new TranscriptScrollView(options.document, {
    follow: "end",
    primary: true,
    overscroll: "chain",
    scrollbar: options.scrollbar ?? "auto",
    ...(options.scrollbarTrackStyle === undefined ? {} : { scrollbarTrackStyle: options.scrollbarTrackStyle }),
    ...(options.scrollbarThumbStyle === undefined ? {} : { scrollbarThumbStyle: options.scrollbarThumbStyle }),
  });
  const dock = new VStack([
    { component: options.pendingMessages, shrink: 1, minSize: 0 },
    { component: options.status, shrink: 1, minSize: 0 },
    ...(options.widgetsAbove === undefined ? [] : [{ component: options.widgetsAbove, shrink: 1, minSize: 0 }]),
    { component: options.editor, shrink: 1, minSize: 3 },
    ...(options.widgetsBelow === undefined ? [] : [{ component: options.widgetsBelow, shrink: 1, minSize: 0 }]),
    { component: options.footer, shrink: 1, minSize: 0 },
  ]);
  const root = new ChatLayout([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]);
  root.onLeaveHeader = options.onLeaveHeader;
  transcript.onLeaveHeader = options.onLeaveHeader;
  return { transcript, root };
}
