import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { TableSelector } from ".";

test("selects a table size with one grid tab stop and arrow keys", () => {
  const onSelect = vi.fn();
  render(<TableSelector onSelect={onSelect} />);

  const grid = screen.getByRole("grid", { name: "表格尺寸" });
  grid.focus();
  fireEvent.keyDown(grid, { key: "ArrowDown" });
  fireEvent.keyDown(grid, { key: "ArrowRight" });
  fireEvent.keyDown(grid, { key: "Enter" });

  expect(onSelect).toHaveBeenCalledWith(2, 2);
  expect(screen.getAllByRole("gridcell").every((cell) => cell.getAttribute("tabindex") === null)).toBe(true);
});
