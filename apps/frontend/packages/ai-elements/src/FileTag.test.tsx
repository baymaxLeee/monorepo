import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { FileTag } from "./FileTag";

test("chip tags use the shared file icon, compact typography and a removable action", async () => {
  const onOpen = vi.fn();
  const onRemove = vi.fn();
  const { container } = render(
    <FileTag filename="example.ts" path="src/example.ts" onOpen={onOpen} onRemove={onRemove} />,
  );

  const trigger = screen.getByRole("button", { name: "打开文件 example.ts" });
  expect(trigger.style.fontSize).toBe("var(--text-compact)");
  expect(trigger.classList.contains("rounded-md")).toBe(true);
  expect(trigger.classList.contains("bg-muted")).toBe(true);
  expect(container.querySelector("svg")?.getAttribute("class")).toContain("lucide-file-type2");
  expect(screen.getByRole("button", { name: "移除 example.ts" }).classList.contains("opacity-0")).toBe(true);

  fireEvent.focus(trigger);
  await waitFor(() => {
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain("src/example.ts");
  });
  fireEvent.click(trigger);
  expect(onOpen).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "移除 example.ts" }));
  expect(onRemove).toHaveBeenCalledOnce();
});

test("chip tags truncate long names in the middle and expose retry for failed uploads", () => {
  const onRetry = vi.fn();
  render(
    <FileTag
      filename="a-very-long-file-name-for-the-design-document.pdf"
      status="failed"
      error="网络失败"
      onRetry={onRetry}
    />,
  );
  const label = screen.getByLabelText("文件 a-very-long-file-name-for-the-design-document.pdf");
  expect(label.textContent).toContain("…");
  expect(label.textContent).toContain(".pdf");
  expect(screen.getByText("网络失败")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重试上传 a-very-long-file-name-for-the-design-document.pdf" }));
  expect(onRetry).toHaveBeenCalledOnce();
});

test("inline tags keep the citation appearance", () => {
  render(<FileTag filename="example.ts" variant="inline" />);
  const label = screen.getByLabelText("文件 example.ts");
  expect(label.classList.contains("text-link")).toBe(true);
  expect(label.style.fontSize).toBe("");
});
