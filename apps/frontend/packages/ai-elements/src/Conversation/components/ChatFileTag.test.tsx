import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { ChatFileTag } from "./ChatFileTag";

test("file tags use the shared file icon and reveal emphasis only on hover", async () => {
  const onOpen = vi.fn();
  const { container } = render(
    <ChatFileTag filename="example.ts" title="example.ts" path="src/example.ts" onOpen={onOpen} />,
  );

  const trigger = screen.getByRole("button", { name: "打开文件 example.ts" });
  const label = screen.getByText("example.ts");
  expect(trigger.classList.contains("underline")).toBe(false);
  expect(trigger.classList.contains("group/file-tag")).toBe(true);
  expect(label.classList.contains("group-hover/file-tag:underline")).toBe(true);
  expect(label.classList.contains("[text-underline-position:under]")).toBe(true);
  expect(label.classList.contains("pb-0.5")).toBe(true);
  expect(trigger.classList.contains("align-middle")).toBe(true);
  expect(trigger.classList.contains("leading-[inherit]")).toBe(true);
  expect(trigger.classList.contains("text-link")).toBe(true);
  expect(trigger.classList.contains("text-sm")).toBe(false);
  expect(container.querySelector("svg")?.getAttribute("class")).toContain("lucide-file-type2");
  expect(container.querySelector("svg")?.getAttribute("class")).toContain("size-[1em]");

  fireEvent.focus(trigger);
  await waitFor(() => {
    const tooltip = document.querySelector('[data-slot="tooltip-content"]');
    expect(tooltip?.textContent).toContain("src/example.ts");
    expect(tooltip?.classList.contains("w-max")).toBe(true);
    expect(tooltip?.classList.contains("max-w-[var(--available-width)]")).toBe(true);
  });
  fireEvent.click(trigger);
  expect(onOpen).toHaveBeenCalledOnce();
});
