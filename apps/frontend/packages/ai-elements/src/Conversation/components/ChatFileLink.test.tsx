import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { FileLink } from "../../FileTag";

test("file links show the full text with keyboard and pointer access to the path", async () => {
  const onOpen = vi.fn();
  const { container } = render(
    <FileLink filename="example.ts" title="example.ts" displayPath="src/example.ts" onOpen={onOpen} />,
  );

  const trigger = screen.getByRole("button", { name: "打开文件 example.ts" });
  expect(trigger.textContent).toBe("example.ts");
  expect(trigger.classList.contains("text-link")).toBe(true);
  expect(trigger.classList.contains("hover:underline")).toBe(true);
  expect(trigger.classList.contains("focus-visible:underline")).toBe(true);
  expect(trigger.querySelector(".lucide-file-type2")).toBeTruthy();
  expect(container.querySelector("a")).toBeNull();

  fireEvent.focus(trigger);
  await waitFor(() => {
    const tooltip = document.querySelector('[data-slot="tooltip-content"]');
    expect(tooltip?.textContent).toContain("src/example.ts");
    expect(tooltip?.classList.contains("w-max")).toBe(true);
    const tooltipStyle = (tooltip as HTMLElement | null)?.style;
    expect(tooltipStyle?.animation).toBe("none");
    expect(tooltipStyle?.maxWidth).toBe("min(20rem, var(--available-width))");
    expect(tooltipStyle?.maxHeight).toBe("min(10rem, var(--available-height))");
  });
  fireEvent.click(trigger);
  expect(onOpen).toHaveBeenCalledOnce();
});
