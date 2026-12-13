import { type Component, ScrollView, VStack } from "#tui";

export interface ChatViewportOptions {
  readonly document: Component;
  readonly pendingMessages: Component;
  readonly editor: Component;
  readonly footer: Component;
}

export interface ChatViewport {
  readonly root: Component;
  readonly transcript: ScrollView;
}

/** Shared fullscreen transcript and fixed input-dock layout. */
export function createChatViewport(options: ChatViewportOptions): ChatViewport {
  const transcript = new ScrollView(options.document, {
    follow: "end",
    primary: true,
    overscroll: "chain",
    scrollbar: "auto",
  });
  const dock = new VStack([
    { component: options.pendingMessages, shrink: 1, minSize: 0 },
    { component: options.editor, shrink: 1, minSize: 3 },
    { component: options.footer, shrink: 1, minSize: 0 },
  ]);
  return {
    transcript,
    root: new VStack([
      { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
    ]),
  };
}
