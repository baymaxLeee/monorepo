import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { ChatScrollPane } from "./ChatScrollPane";

it("tracks the editor viewport in the panel and hides its thumb after the last scroll", () => {
  vi.useFakeTimers();
  try {
    const { container } = render(
      <ChatScrollPane viewportSelector=".cm-scroller">
        <div className="cm-scroller" data-testid="editor">
          <div data-testid="nested" />
        </div>
      </ChatScrollPane>,
    );
    const editor = screen.getByTestId("editor");
    const thumb = container.querySelector<HTMLElement>('[aria-hidden="true"]')!;
    Object.defineProperties(editor, { clientHeight: { value: 200 }, scrollHeight: { value: 600 } });
    fireEvent.scroll(screen.getByTestId("nested"));
    expect(thumb.hasAttribute("data-visible")).toBe(false);
    fireEvent.scroll(editor, { target: { scrollTop: 200 } });
    expect(thumb.hasAttribute("data-visible")).toBe(true);
    expect(thumb.style.height).toBe("48px");
    expect(thumb.style.transform).toBe("translateY(76px)");
    vi.advanceTimersByTime(500);
    fireEvent.scroll(editor, { target: { scrollTop: 400 } });
    vi.advanceTimersByTime(500);
    expect(thumb.hasAttribute("data-visible")).toBe(true);
    expect(thumb.style.transform).toBe("translateY(152px)");
    vi.advanceTimersByTime(200);
    expect(thumb.hasAttribute("data-visible")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
