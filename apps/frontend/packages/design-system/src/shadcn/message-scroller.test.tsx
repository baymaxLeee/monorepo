import { fireEvent, render } from "@testing-library/react";
import { expect, test } from "vitest";

import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "./message-scroller";

test("the focused transcript stays free of a left-edge shadow during keyboard shortcuts", () => {
  const { container } = render(
    <MessageScrollerProvider>
      <MessageScroller>
        <MessageScrollerViewport>
          <MessageScrollerContent>消息</MessageScrollerContent>
        </MessageScrollerViewport>
      </MessageScroller>
    </MessageScrollerProvider>,
  );

  const viewport = container.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
  expect(viewport).not.toBeNull();
  viewport?.focus();
  for (const key of ["Shift", "Meta", "Escape", "ArrowDown"]) {
    fireEvent.keyDown(viewport!, { key, shiftKey: ["Shift", "Meta"].includes(key), metaKey: key === "Meta" });
    expect(document.activeElement).toBe(viewport);
    expect(viewport?.className).not.toContain("focus-visible:shadow-");
  }
  expect(viewport?.getAttribute("class")).toContain("forced-colors:focus-visible:outline-2");
});
