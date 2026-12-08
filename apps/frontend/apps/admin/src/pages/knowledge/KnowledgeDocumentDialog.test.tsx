import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { KnowledgeDocumentDialog } from "./KnowledgeDocumentDialog";

const { getMyDocument, updateMyDocument, editor } = vi.hoisted(() => ({
  getMyDocument: vi.fn(),
  updateMyDocument: vi.fn(),
  editor: vi.fn(() => null),
}));

vi.mock("@repo/api/knowledge", () => ({ getMyDocument, updateMyDocument }));

vi.mock("@repo/editors/markdown-editor", () => ({
  MarkdownEditor: editor,
}));

test("an editor failure leaves the preview dialog open and dismissible", async () => {
  getMyDocument.mockResolvedValue({ title: "示例", filename: "example.md", content_md: "正文" });
  editor.mockImplementation(() => {
    throw new Error("Editor failed");
  });
  const onOpenChange = vi.fn();
  render(<KnowledgeDocumentDialog documentId="example" onOpenChange={onOpenChange} onSaved={vi.fn()} />);
  expect((await screen.findByRole("alert")).textContent).toContain("文档预览失败");
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

test("a failed document switch cannot save the previous draft and can be retried", async () => {
  editor.mockImplementation(() => null);
  getMyDocument
    .mockResolvedValueOnce({ title: "文档 A", filename: "a.md", content_md: "内容 A" })
    .mockRejectedValueOnce(new Error("加载失败"))
    .mockResolvedValueOnce({ title: "文档 B", filename: "b.md", content_md: "内容 B" });
  const props = { onOpenChange: vi.fn(), onSaved: vi.fn() };
  const { rerender } = render(<KnowledgeDocumentDialog documentId="a" {...props} />);
  await screen.findByDisplayValue("文档 A");
  rerender(<KnowledgeDocumentDialog documentId="b" {...props} />);
  await screen.findByRole("alert");
  expect(screen.queryByDisplayValue("文档 A")).toBeNull();
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByDisplayValue("文档 B");
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(updateMyDocument).toHaveBeenCalledWith("b", { title: "文档 B", content_md: "内容 B" });
});

test("finishing a save after switching documents leaves the new editor open", async () => {
  editor.mockImplementation(() => null);
  getMyDocument.mockImplementation(async (id) => ({ title: id, filename: id, content_md: id }));
  let finishSave!: () => void;
  updateMyDocument.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishSave = resolve;
    }),
  );
  const props = { onOpenChange: vi.fn(), onSaved: vi.fn() };
  const { rerender } = render(<KnowledgeDocumentDialog documentId="a" {...props} />);
  await screen.findByDisplayValue("a");
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  rerender(<KnowledgeDocumentDialog documentId="b" {...props} />);
  await screen.findByDisplayValue("b");
  await act(async () => finishSave());
  expect(props.onSaved).toHaveBeenCalledOnce();
  expect(props.onOpenChange).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue("b")).toBeTruthy();
});
