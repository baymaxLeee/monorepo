import { Calendar } from "@repo/design-system";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { Progress } from "../shadcn/progress";
import { Meter } from "./meter";
import { NumberInput } from "./number-field";
import { Tabs, TabsList, TabsTrigger } from "./tabs";
import { ToggleGroup, ToggleGroupItem } from "./toggle-group";
import { Toolbar, ToolbarButton } from "./toolbar";

test("meter exposes capacity rather than completion semantics", () => {
  render(<Meter value={35} aria-label="上下文用量" />);
  expect(screen.getByRole("meter", { name: "上下文用量" }).getAttribute("aria-valuenow")).toBe("35");
});
test("number field enforces bounds and supports keyboard stepping", () => {
  const change = vi.fn();
  render(
    <>
      <label htmlFor="amount">数量</label>
      <NumberInput id="amount" defaultValue={2} min={1} max={3} onValueChange={change} />
    </>,
  );
  const input = screen.getByRole("textbox", { name: "数量" });
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(change.mock.calls.at(-1)?.[0]).toBe(3);
  expect(screen.getByRole("button", { name: "增加" }).hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(change.mock.calls.at(-1)?.[0]).toBe(2);
});
test("toolbar moves focus across its actions", async () => {
  render(
    <Toolbar aria-label="预览操作">
      <ToolbarButton>下载</ToolbarButton>
      <ToolbarButton>关闭</ToolbarButton>
    </Toolbar>,
  );
  const download = screen.getByRole("button", { name: "下载" });
  act(() => download.focus());
  fireEvent.keyDown(download, { key: "ArrowRight" });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "关闭" })));
});

test("vertical tabs expose their orientation and move focus with ArrowDown", async () => {
  render(
    <Tabs orientation="vertical">
      <TabsList aria-label="Sections">
        <TabsTrigger value="one">First tab</TabsTrigger>
        <TabsTrigger value="two">Second tab</TabsTrigger>
      </TabsList>
    </Tabs>,
  );
  expect(screen.getByRole("tablist").getAttribute("aria-orientation")).toBe("vertical");
  const first = screen.getByRole("tab", { name: "First tab" });
  act(() => first.focus());
  fireEvent.keyDown(first, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Second tab" })));
});

test("vertical toggle groups move focus with ArrowDown", async () => {
  render(
    <ToggleGroup orientation="vertical">
      <ToggleGroupItem value="one">First toggle</ToggleGroupItem>
      <ToggleGroupItem value="two">Second toggle</ToggleGroupItem>
    </ToggleGroup>,
  );
  const first = screen.getByRole("button", { name: "First toggle" });
  act(() => first.focus());
  fireEvent.keyDown(first, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Second toggle" })));
});

test("progress reflects value changes in its indicator width", () => {
  const { container, rerender } = render(<Progress value={25} />);
  const indicator = container.querySelector<HTMLElement>('[data-slot="progress-indicator"]')!;
  expect(indicator.style.width).toBe("25%");
  rerender(<Progress value={75} />);
  expect(indicator.style.width).toBe("75%");
});

test("calendar arrow navigation focuses the next day", async () => {
  const date = new Date(2026, 4, 11);
  const { container } = render(<Calendar mode="single" defaultMonth={date} selected={date} />);
  const days = container.querySelectorAll<HTMLButtonElement>("button[data-day]");
  const first = [...days].find((button) => button.textContent === "11")!;
  const next = [...days].find((button) => button.textContent === "12")!;
  act(() => first.focus());
  fireEvent.keyDown(first, { key: "ArrowRight" });
  await waitFor(() => expect(document.activeElement).toBe(next));
});
