import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { PageInput } from "./Toolbar";

test("Escape cancels a page edit without committing during blur", () => {
  const onCommit = vi.fn();
  render(<PageInput value={2} numPages={10} disabled={false} onCommit={onCommit} />);
  const input = screen.getByRole("textbox", { name: "page-input" });

  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "7" } });
  fireEvent.keyDown(input, { key: "Escape" });

  expect(onCommit).not.toHaveBeenCalled();
  expect((input as HTMLInputElement).value).toBe("2");
});
