import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { KnowledgeDocumentDialog } from "./KnowledgeDocumentDialog";

vi.mock("@repo/api/knowledge", () => ({
  getMyDocument: async () => ({ title: "示例", filename: "example.md", content_md: "正文" }),
}));

vi.mock("@repo/editors/markdown-editor", () => ({
  MarkdownEditor() {
    throw new RangeError("Duplicate use of selection JSON ID gapcursor");
  },
}));

test("an editor failure leaves the preview dialog open and dismissible", async () => {
  const onOpenChange = vi.fn();
  render(<KnowledgeDocumentDialog documentId="example" onOpenChange={onOpenChange} onSaved={vi.fn()} />);
  expect((await screen.findByRole("alert")).textContent).toContain("文档预览失败");
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
