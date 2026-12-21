import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { FileLink, FileTag } from "./FileTag";

test("chip tags use the shared file icon, compact typography and a removable action", async () => {
  const onOpen = vi.fn();
  const onRemove = vi.fn();
  const { container } = render(
    <FileTag filename="example.ts" displayPath="src/example.ts" onOpen={onOpen} onRemove={onRemove} />,
  );

  const trigger = screen.getByRole("button", { name: "打开文件 example.ts" });
  expect(trigger.style.fontSize).toBe("var(--text-xs)");
  expect(trigger.parentElement?.classList.contains("rounded-full")).toBe(true);
  expect(trigger.parentElement?.contains(screen.getByRole("button", { name: "移除 example.ts" }))).toBe(true);
  expect(container.querySelector("svg")?.getAttribute("class")).toContain("lucide-file-type2");
  expect(screen.getByRole("button", { name: "移除 example.ts" }).classList.contains("opacity-0")).toBe(false);

  fireEvent.focus(trigger);
  await waitFor(() => {
    const tooltip = document.querySelector('[data-slot="tooltip-content"]');
    expect(tooltip?.textContent).toContain("src/example.ts");
    expect(tooltip?.classList.contains("overflow-auto")).toBe(true);
    const tooltipStyle = (tooltip as HTMLElement | null)?.style;
    expect(tooltipStyle?.animation).toBe("none");
    expect(tooltipStyle?.maxWidth).toBe("min(20rem, var(--available-width))");
    expect(tooltipStyle?.maxHeight).toBe("min(10rem, var(--available-height))");
  });
  fireEvent.click(trigger);
  expect(onOpen).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "移除 example.ts" }));
  expect(onRemove).toHaveBeenCalledOnce();
  expect(onOpen).toHaveBeenCalledOnce();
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
  expect(label.textContent?.split(".pdf")).toHaveLength(2);
  expect(screen.getByText("网络失败")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重试上传 a-very-long-file-name-for-the-design-document.pdf" }));
  expect(onRetry).toHaveBeenCalledOnce();
});

test("a reference without a viewer has no interactive affordance", () => {
  render(<FileLink filename="example.md" title="报告" displayPath="example.md" />);
  expect(screen.getByTitle("example.md").textContent).toBe("报告");
  expect(screen.queryByRole("button")).toBeNull();
});

test("image tags show upload status, then a thumbnail, and keep the filename when the image fails", () => {
  const tag = <FileTag filename="火锅鸡.jpg" thumbnailUrl="blob:preview" />;
  const { container, rerender } = render(<FileTag filename="火锅鸡.jpg" status="uploading" />);
  expect(screen.getByLabelText("上传中")).toBeTruthy();
  rerender(tag);
  const image = container.querySelector("img");
  expect(image?.getAttribute("src")).toBe("blob:preview");
  fireEvent.error(image!);
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getByLabelText("文件 火锅鸡.jpg").textContent).toBe("火锅鸡.jpg");
  expect(screen.getByLabelText("文件 火锅鸡.jpg").hasAttribute("title")).toBe(false);
});

test("sent and editable images use identical chip and thumbnail styling", () => {
  const image = { filename: "photo.webp", thumbnailUrl: "blob:photo" };
  const { container, rerender } = render(<FileTag {...image} onOpen={vi.fn()} onRemove={vi.fn()} />);
  expect(container.firstElementChild?.classList.contains("hover:bg-accent")).toBe(true);
  expect(screen.getByRole("button", { name: "打开文件 photo.webp" }).classList.contains("cursor-pointer")).toBe(true);
  const chip = container.firstElementChild?.className;
  const thumbnail = container.querySelector("img")?.className;
  rerender(<FileTag {...image} onOpen={vi.fn()} />);
  expect(container.firstElementChild?.className).toBe(chip);
  expect(container.querySelector("img")?.className).toBe(thumbnail);
});
