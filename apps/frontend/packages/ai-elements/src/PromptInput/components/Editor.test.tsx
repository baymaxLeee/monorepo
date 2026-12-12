import { Dialog, DialogContent, DialogTitle } from "@repo/design-system";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { beforeAll, afterAll, expect, test, vi } from "vitest";

import type { PromptInputRef, PromptInputValue } from "../interface";
import Editor from "./Editor";

test("empty draft exposes placeholder state without covering entered text", async () => {
  const ref = createRef<PromptInputRef>();
  render(<Editor ref={ref} />);
  const input = await screen.findByRole("textbox", { name: "消息" });
  await waitFor(() => expect(input.dataset.empty).toBe("true"));
  await act(() => ref.current?.editor?.commands.insertContent("正文"));
  expect(input.dataset.empty).toBe("false");
  act(() => ref.current?.clear());
  expect(input.dataset.empty).toBe("true");
});

test("send becomes available for text or a ready file and resets after clearing", async () => {
  const ref = createRef<PromptInputRef>();
  render(<Editor ref={ref} />);
  const send = await screen.findByRole("button", { name: "发送消息" });
  expect(send.hasAttribute("disabled")).toBe(true);
  await act(() => ref.current?.editor?.commands.insertContent("  "));
  expect(send.hasAttribute("disabled")).toBe(true);
  await act(() => ref.current?.editor?.commands.insertContent("正文"));
  expect(send.hasAttribute("disabled")).toBe(false);
  act(() => ref.current?.clear());
  expect(send.hasAttribute("disabled")).toBe(true);
  act(() => ref.current?.insertFiles([new File(["草稿"], "plan.txt", { type: "text/plain" })]));
  expect(send.hasAttribute("disabled")).toBe(false);
});

test("autofocus focuses the composer without requesting page scroll", async () => {
  const ref = createRef<PromptInputRef>();
  render(<Editor ref={ref} autoFocus />);
  const editor = ref.current?.editor;
  expect(editor).toBeTruthy();
  const scrollRequests: boolean[] = [];
  const recordTransaction = ({ transaction }: { transaction: { scrolledIntoView: boolean } }) => {
    scrollRequests.push(transaction.scrolledIntoView);
  };
  editor?.on("transaction", recordTransaction);
  const input = await screen.findByRole("textbox", { name: "消息" });
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(scrollRequests).not.toContain(true);
  editor?.off("transaction", recordTransaction);
});

// ProseMirror measures DOM ranges; jsdom has no layout implementation.
beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});
afterAll(() => {
  delete (Range.prototype as Partial<Range>).getClientRects;
  delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
});

test("mention popup inside a dialog retains editor focus and selects with keyboard", async () => {
  const ref = createRef<PromptInputRef>();
  const submit = vi.fn();
  render(
    <Dialog defaultOpen>
      <DialogContent>
        <DialogTitle>编辑消息</DialogTitle>
        <Editor
          ref={ref}
          mentionSource={() => [
            { id: "one", label: "第一份文件" },
            { id: "two", label: "第二份文件" },
          ]}
          onSubmit={submit}
        />
      </DialogContent>
    </Dialog>,
  );
  const input = await screen.findByRole("combobox", { name: "消息" });
  await waitFor(() => expect(ref.current?.editor).toBeTruthy());
  act(() => {
    input.focus();
    ref.current?.editor?.commands.insertContent("@");
  });
  const list = await screen.findByRole("listbox", { name: "输入建议" });
  expect(input.getAttribute("aria-controls")).toBe(list.id);
  expect(input.getAttribute("aria-expanded")).toBe("true");
  expect(list.closest('[data-slot="popover-content"]')?.parentElement?.style.zIndex).toBe("1050");
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await waitFor(() =>
    expect(document.getElementById(input.getAttribute("aria-activedescendant") ?? "")?.textContent).toContain(
      "第二份文件",
    ),
  );
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(ref.current?.getValue().tokens[0]?.id).toBe("two"));
  expect(submit).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute("aria-expanded")).toBe("false");
});

test("upload retry changes generic state and removal releases preview resources", async () => {
  const ref = createRef<PromptInputRef>();
  const added = vi.fn();
  const create = vi.fn(() => "blob:preview");
  const revoke = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }));
  try {
    const view = render(<Editor ref={ref} onFilesAdded={added} />);
    await waitFor(() => expect(ref.current?.editor).toBeTruthy());
    act(() => ref.current?.insertFiles([new File(["image"], "photo.png", { type: "image/png" })]));
    const token = ref.current!.getValue().tokens[0];
    expect(token.status).toBe("uploading");
    act(() => ref.current?.updateToken(token.id, { status: "failed", error: "network" }));
    fireEvent.click(await screen.findByRole("button", { name: "重试上传 photo.png" }));
    expect(ref.current!.getValue().tokens[0].status).toBe("uploading");
    expect(added).toHaveBeenCalledTimes(2);
    fireEvent.click(await screen.findByRole("button", { name: "移除 photo.png" }));
    expect(ref.current!.getValue().files).toEqual({});
    expect(revoke).toHaveBeenCalledWith("blob:preview");
    view.unmount();
    expect(revoke).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("composer has a name, retains draft during generation and offers stop", async () => {
  const stop = vi.fn();
  const submit = vi.fn();
  const { rerender } = render(<Editor defaultValue="草稿" onSubmit={submit} />);
  const input = await screen.findByRole("textbox", { name: "消息" });
  expect(input.getAttribute("aria-multiline")).toBe("true");
  rerender(<Editor defaultValue="草稿" loading onStop={stop} onSubmit={submit} />);
  expect(input.getAttribute("contenteditable")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
  expect(stop).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
  expect(input.textContent).toBe("草稿");
});

test("steering mode shows Stop while empty and switches to Send when content is present", async () => {
  const ref = createRef<PromptInputRef>();
  const stop = vi.fn();
  const submit = vi.fn();
  render(<Editor ref={ref} loading submitWhileLoading onStop={stop} onSubmit={submit} />);
  const input = await screen.findByRole("textbox", { name: "消息" });
  expect(input.getAttribute("contenteditable")).toBe("true");
  expect(screen.queryByRole("button", { name: "补充当前任务" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
  expect(stop).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();

  await act(() => ref.current?.editor?.commands.insertContent("补充要求"));
  expect(screen.queryByRole("button", { name: "停止生成" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "补充当前任务" }));
  expect(submit).toHaveBeenCalledOnce();
  expect(input.textContent).toBe("补充要求");

  act(() => ref.current?.clear());
  expect(screen.getByRole("button", { name: "停止生成" })).toBeTruthy();
});

test("during startup the user can stop or keep typing, then explicitly submit once the run is ready", async () => {
  const submit = vi.fn();
  const stop = vi.fn();
  const error = vi.fn();
  const ref = createRef<PromptInputRef>();
  const props = { loading: true, ref, onSubmit: submit, onStop: stop, onError: error };
  const view = render(<Editor {...props} submitWhileLoading="pending" />);
  const input = await screen.findByRole("textbox", { name: "消息" });
  expect(screen.getByRole("button", { name: "停止生成" }).hasAttribute("disabled")).toBe(false);
  await act(() => ref.current?.editor?.commands.insertContent("轻装露营"));
  expect(screen.getByRole("button", { name: "任务启动中" }).hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(error).toHaveBeenCalledWith(expect.stringContaining("请稍后再次发送"));
  expect(stop).not.toHaveBeenCalled();
  view.rerender(<Editor {...props} submitWhileLoading />);
  expect(submit).not.toHaveBeenCalled();
  expect(input.textContent).toBe("轻装露营");
  fireEvent.click(screen.getByRole("button", { name: "补充当前任务" }));
  expect(submit).toHaveBeenCalledTimes(1);
});

test("IME confirmation does not send, plain Enter sends once", async () => {
  const submit = vi.fn();
  render(<Editor defaultValue="中文" onSubmit={submit} />);
  const input = await screen.findByRole("textbox", { name: "消息" });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229, ctrlKey: true });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(submit).toHaveBeenCalledTimes(1);
});

test("a native pinyin suffix deletion reaches the document in one composition transaction", async () => {
  const ref = createRef<PromptInputRef>();
  const change = vi.fn();
  render(<Editor ref={ref} defaultValue="nihao" onChange={change} />);
  const input = await screen.findByRole("textbox", { name: "消息" });
  const editor = ref.current!.editor!;
  await act(() => editor.commands.setTextSelection(6));
  fireEvent.compositionStart(input);
  change.mockClear();
  const transaction = vi.fn();
  editor.on("transaction", transaction);
  const markedText = input.querySelector("p")!.firstChild as Text;
  markedText.deleteData(4, 1);
  await waitFor(() => expect(editor.state.doc.textContent).toBe("niha"));
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(transaction.mock.calls[0]?.[0].transaction.getMeta("composition")).toBeTruthy();
  expect(input.querySelector("p")!.firstChild).toBe(markedText);
  expect(change).not.toHaveBeenCalled();

  markedText.replaceData(0, 4, "你好");
  fireEvent.compositionEnd(input, { data: "你好" });
  await waitFor(() => expect(change).toHaveBeenCalledTimes(1));
  expect(change.mock.lastCall?.[0].text).toBe("你好");
});

test("IME composition hides the placeholder before its text settles", async () => {
  render(<Editor />);
  const input = await screen.findByRole("textbox", { name: "消息" });
  await waitFor(() => expect(input.dataset.empty).toBe("true"));

  fireEvent.compositionStart(input);
  expect(input.hasAttribute("data-composing")).toBe(true);
  fireEvent.compositionUpdate(input, { data: "nihao" });

  fireEvent.compositionUpdate(input, { data: "" });
  expect(input.hasAttribute("data-composing")).toBe(true);
  fireEvent.compositionEnd(input, { data: "" });
  await waitFor(() => expect(input.hasAttribute("data-composing")).toBe(false));
  expect(input.dataset.empty).toBe("true");
});

test("IME composition owns draft changes until the composed text settles", async () => {
  const ref = createRef<PromptInputRef>();
  const change = vi.fn();
  const view = render(<Editor ref={ref} defaultValue="我要视频" onChange={change} />);
  const input = await screen.findByRole("textbox", { name: "消息" });
  const editor = ref.current?.editor;
  expect(editor).toBeTruthy();
  change.mockClear();

  fireEvent.compositionStart(input);
  act(() => {
    editor?.chain().focus("end").insertContent("ban ben").run();
    const textLength = editor?.state.doc.textContent.length ?? 0;
    editor?.commands.deleteRange({ from: textLength - 2, to: textLength + 1 });
    editor?.commands.insertContent("fa");
  });
  view.rerender(<Editor ref={ref} defaultValue="我要视频" onChange={change} loading />);

  expect(ref.current?.editor).toBe(editor);
  expect(input.textContent).toBe("我要视频ban fa");
  expect(change).not.toHaveBeenCalled();

  fireEvent.compositionEnd(input);
  await waitFor(() => expect(change).toHaveBeenCalledTimes(1));
  expect(change.mock.lastCall?.[0].text).toBe("我要视频ban fa");
});

test("draft restoration preserves inline tokens and empty lines", async () => {
  const ref = createRef<PromptInputRef>();
  render(<Editor ref={ref} />);
  await waitFor(() => expect(ref.current?.editor).toBeTruthy());
  const token = { id: "file", kind: "file", label: "附件", status: "ready" as const };
  const draft: PromptInputValue = {
    text: "查看 [[file]]\n\n然后解释",
    segments: [
      { type: "text", text: "查看 " },
      { type: "token", token },
      { type: "text", text: "\n\n然后解释" },
    ],
    tokens: [token],
    files: {},
  };
  act(() => ref.current?.setValue(draft));
  expect(ref.current?.getValue().text).toBe(draft.text);
});

test("failed attachments block submit without destroying the draft", async () => {
  const ref = createRef<PromptInputRef>();
  const submit = vi.fn();
  const error = vi.fn();
  render(<Editor ref={ref} onSubmit={submit} onError={error} />);
  await waitFor(() => expect(ref.current?.editor).toBeTruthy());
  const token = { id: "file", kind: "file", label: "附件", status: "failed" as const, error: "网络失败" };
  act(() =>
    ref.current?.setValue({ text: "[[file]]", segments: [{ type: "token", token }], tokens: [token], files: {} }),
  );
  fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
  expect(error).toHaveBeenCalledWith(expect.stringContaining("上传失败"));
  expect(submit).not.toHaveBeenCalled();
  expect(ref.current?.getValue().tokens).toHaveLength(1);
});

test("text-only composers hide attachment actions", () => {
  render(<Editor maxFiles={0} />);
  expect(screen.queryByRole("button", { name: "添加附件" })).toBeNull();
});

test("composer header shares the input surface and is separated from the editor", async () => {
  const { container } = render(<Editor headerRender={() => <div>任务进度</div>} />);
  const surface = container.querySelector('[data-slot="input-group"]');
  const header = surface?.querySelector('[data-slot="prompt-input-header"]');
  const input = await screen.findByRole("textbox", { name: "消息" });
  expect(header?.textContent).toBe("任务进度");
  expect(header?.classList.contains("border-b")).toBe(true);
  expect(Boolean(header && header.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});

test("composer keeps one resting surface size with or without custom controls", () => {
  const { container, rerender } = render(<Editor maxFiles={0} />);
  const surface = container.querySelector('[data-slot="input-group"]');
  expect(surface?.classList.contains("min-h-24")).toBe(true);
  expect(surface?.querySelector(".prompt-input-footer")?.classList.contains("min-h-10")).toBe(true);
  expect(surface?.classList.contains("has-[[data-slot=input-group-control]:focus-visible]:ring-1")).toBe(true);
  expect(surface?.classList.contains("has-[[data-slot=input-group-control]:focus-visible]:ring-3")).toBe(false);
  expect(surface?.classList.contains("has-disabled:bg-background!")).toBe(true);
  expect(surface?.classList.contains("has-disabled:opacity-100!")).toBe(true);

  rerender(<Editor footerStartRender={() => <span>左侧控件</span>} footerEndRender={() => <span>右侧控件</span>} />);
  expect(surface?.classList.contains("min-h-24")).toBe(true);
  expect(surface?.querySelector(".prompt-input-footer")?.classList.contains("min-h-10")).toBe(true);
  expect(surface?.querySelector(".prompt-input-tools")?.textContent).toContain("左侧控件");
  expect(surface?.querySelector(".prompt-input-actions")?.textContent).toContain("右侧控件");
});

test("a draft attachment opens from its file tag while removal only edits the draft", async () => {
  const ref = createRef<PromptInputRef>();
  render(<Editor ref={ref} />);
  await waitFor(() => expect(ref.current?.editor).toBeTruthy());
  act(() => ref.current?.insertFiles([new File(["hello"], "note.txt", { type: "text/plain" })]));
  const open = await screen.findByRole("button", { name: "打开文件 note.txt" });
  fireEvent.click(open);
  const dialog = await screen.findByRole("dialog", { name: "note.txt" }, { timeout: 5000 });
  expect(await screen.findByText("hello")).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "移除 note.txt" }));
  expect(ref.current?.getValue().tokens).toEqual([]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("draft images open in the image viewer and toggle original size", async () => {
  const ref = createRef<PromptInputRef>();
  render(<Editor ref={ref} />);
  await waitFor(() => expect(ref.current?.editor).toBeTruthy());
  act(() => ref.current?.insertFiles([new File(["image"], "portrait.webp", { type: "image/webp" })]));
  fireEvent.click(await screen.findByRole("button", { name: "打开文件 portrait.webp" }));
  const dialog = await screen.findByRole("dialog", { name: "图片预览" }, { timeout: 5000 });
  fireEvent.click(screen.getByRole("button", { name: "查看原始尺寸" }));
  expect(screen.getByRole("button", { name: "适应窗口" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(ref.current?.getValue().tokens).toHaveLength(1);
});
