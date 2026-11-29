import { fireEvent, render } from "@testing-library/react";
import { expect, test } from "vitest";

import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "./message-scroller";

test("an unhandled Escape does not newly highlight the focused structural viewport", () => {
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
  expect(viewport?.getAttribute("class")).toContain("focus-visible:shadow-[inset_3px_0_var(--ring)]");

  viewport?.focus();
  fireEvent.keyDown(viewport!, { key: "Escape" });
  expect(document.activeElement).toBe(viewport);
  expect(viewport?.getAttribute("class")).not.toContain("focus-visible:shadow-[inset_3px_0_var(--ring)]");
  expect(viewport?.getAttribute("class")).toContain("forced-colors:focus-visible:outline-2");

  fireEvent.keyDown(viewport!, { key: "ArrowDown" });
  expect(viewport?.getAttribute("class")).toContain("focus-visible:shadow-[inset_3px_0_var(--ring)]");
});
