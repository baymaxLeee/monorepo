import { render } from "@testing-library/react";
import { expect, test } from "vitest";

import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "../shadcn/message-scroller";

test("the default message scroller reserves scrollbar space and defers offscreen rows", () => {
  const { getByRole, getByText } = render(
    <MessageScrollerProvider>
      <MessageScroller>
        <MessageScrollerViewport>
          <MessageScrollerContent>
            <MessageScrollerItem>Message</MessageScrollerItem>
          </MessageScrollerContent>
        </MessageScrollerViewport>
      </MessageScroller>
    </MessageScrollerProvider>,
  );

  expect(getByRole("log").parentElement?.classList.contains("scrollbar-gutter-stable")).toBe(true);
  expect(getByText("Message").classList.contains("[content-visibility:auto]")).toBe(true);
});
