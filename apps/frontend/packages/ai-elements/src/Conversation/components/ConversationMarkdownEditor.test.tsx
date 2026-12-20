import { MarkdownEditor, type MarkdownEditorRef } from "@repo/editors/markdown-editor";
import { act, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { expect, it, vi } from "vitest";

import { workspaceReportImageLoader } from "../lib/report-images";

it("shows copied workspace images and keeps relative paths when editing Markdown", async () => {
  const ref = createRef<MarkdownEditorRef>();
  const onChange = vi.fn();
  const read = vi.fn(async () => new Blob(["png"], { type: "image/png" }));
  const load = workspaceReportImageLoader("reports/review/report.md", undefined, read);
  const original = "# Review\n\n![Panel](./shots/01-panel.png)";
  render(
    <MarkdownEditor
      ref={ref}
      value={original}
      contentType="markdown"
      imageLoader={load}
      editable
      onChange={onChange}
    />,
  );
  await waitFor(() => expect(screen.getByAltText("Panel").getAttribute("src")).toBe("data:image/png;base64,cG5n"), {
    timeout: 10_000,
  });
  expect(read).toHaveBeenCalledExactlyOnceWith("reports/review/shots/01-panel.png");
  act(() => {
    ref.current!.editor!.commands.setTextSelection(2);
  });
  expect(onChange).not.toHaveBeenCalled();
  act(() => {
    ref.current!.editor!.commands.insertContentAt(1, "Updated ");
  });
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  const saved = onChange.mock.lastCall![0] as string;
  expect(saved).toContain("Updated Review");
  expect(saved).toContain("![Panel](./shots/01-panel.png)");
  expect(saved).not.toContain("data:image");
});

it("does not rewrite Markdown on mount and preserves links, tables and code after editing", async () => {
  const ref = createRef<MarkdownEditorRef>();
  const onChange = vi.fn();
  const original =
    '# Notes\n\n[Link](https://example.com)\n\n| A | B |\n| --- | --- |\n| one | two |\n\n```js\nconst value = "<tag>";\n```\n';
  render(<MarkdownEditor ref={ref} value={original} contentType="markdown" editable onChange={onChange} />);
  await waitFor(() => expect(ref.current?.editor).toBeTruthy(), { timeout: 10_000 });
  expect(onChange).not.toHaveBeenCalled();
  const editor = ref.current!.editor!;
  act(() => {
    editor.commands.insertContentAt(1, "Updated ");
  });
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  const saved = onChange.mock.lastCall![0] as string;
  expect(saved).toContain("Updated Notes");
  expect(saved).toContain("[Link](https://example.com)");
  expect(saved).toContain("one");
  expect(saved).toContain("two");
  expect(saved).toContain('```js\nconst value = "<tag>";\n```');
  expect(editor.getJSON().content?.some((node) => node.type === "table")).toBe(true);
});

it("restores saved underline marks and preserves them after further edits", async () => {
  const ref = createRef<MarkdownEditorRef>();
  const onChange = vi.fn();
  render(
    <MarkdownEditor ref={ref} value="**<u>underlined</u>**" contentType="markdown" editable onChange={onChange} />,
  );
  await waitFor(() => expect(ref.current?.editor).toBeTruthy(), { timeout: 10_000 });
  const editor = ref.current!.editor!;
  expect(editor.view.dom.querySelector("u")?.textContent).toBe("underlined");
  expect(onChange).not.toHaveBeenCalled();
  act(() => {
    editor.commands.insertContentAt(1, "Updated ");
  });
  expect(onChange.mock.lastCall![0]).toContain("<u>");
});
