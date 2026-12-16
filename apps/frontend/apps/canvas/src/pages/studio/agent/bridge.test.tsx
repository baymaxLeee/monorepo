import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { createStudioStore, StudioStoreProvider } from "../store";
import { ShotTitle } from "../storyboard/ShotTitle";
import { createCanvasBridge } from "./bridge";
import { BrowserActionDialog } from "./BrowserActionDialog";

test("WebMCP requires its own confirmation, honors refusal and unregisters on exit", async () => {
  type BrowserTool = { name: string; execute: (input: unknown) => Promise<unknown> };
  const tools = new Map<string, BrowserTool>();
  const previous = Object.getOwnPropertyDescriptor(document, "modelContext");
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: {
      async registerTool(tool: BrowserTool, { signal }: { signal: AbortSignal }) {
        tools.set(tool.name, tool);
        signal.addEventListener("abort", () => tools.delete(tool.name));
      },
    },
  });
  const page = createCanvasBridge();
  const unmount = page.mount();
  const onRename = vi.fn(async (_id: string, name: string) => name);
  try {
    render(
      <StudioStoreProvider store={createStudioStore()}>
        <BrowserActionDialog bridge={page} />
        <ShotTitle shotId="shot" index={0} name="开场" onRename={onRename} />
      </StudioStoreProvider>,
    );
    expect([...tools.keys()].sort()).toEqual(["act", "query", "snapshot"]);
    const rename = () =>
      tools.get("act")!.execute({ steps: [{ ref: "当前分镜名称", action: "rename", args: ["雨夜"] }] });
    const declined = rename();
    fireEvent.click(await screen.findByRole("button", { name: "拒绝" }));
    expect(await declined).toMatchObject({ ok: false });
    expect(onRename).not.toHaveBeenCalled();
    const pending = rename();
    expect(await screen.findByText("保存当前分镜的新名称")).toBeTruthy();
    expect(screen.getByText("雨夜")).toBeTruthy();
    expect(onRename).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "允许一次" }));
      expect(await pending).toMatchObject({ ok: true });
    });
    expect(onRename).toHaveBeenCalledExactlyOnceWith("shot", "雨夜");
    const cancelled = rename();
    await waitFor(() => expect(page.browserRequest()).toBeTruthy());
    act(unmount);
    expect(await cancelled).toMatchObject({ ok: false });
    expect(tools.size).toBe(0);
    expect(onRename).toHaveBeenCalledTimes(1);
  } finally {
    if (tools.size) act(unmount);
    if (previous) Object.defineProperty(document, "modelContext", previous);
    else Reflect.deleteProperty(document, "modelContext");
  }
});
