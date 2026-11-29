import { act, fireEvent, isInaccessible, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from "./confirmation";
import { FileTree, FileTreeFile, FileTreeFolder } from "./file-tree";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "./reasoning";
import { TestResults } from "./test-results";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "./tool";

vi.mock("./message", () => ({ MessageResponse: ({ children }: { children: string }) => <div>{children}</div> }));

test("tool input may be absent while streaming, and errors remain inspectable", () => {
  const { rerender } = render(
    <Tool defaultOpen>
      <ToolHeader type="tool-fetch" state="input-streaming" />
      <ToolContent>
        <ToolInput input={undefined} />
      </ToolContent>
    </Tool>,
  );
  expect(screen.getByRole("button", { name: /fetch/ }).getAttribute("aria-expanded")).toBe("true");
  rerender(
    <Tool defaultOpen>
      <ToolHeader type="tool-fetch" state="output-error" />
      <ToolContent>
        <ToolOutput output={undefined} errorText="请求失败" />
      </ToolContent>
    </Tool>,
  );
  expect(isInaccessible(screen.getByText("请求失败"))).toBe(false);
});

test("a user's tool disclosure choice survives tool state updates", () => {
  const view = (running: boolean) => (
    <Tool defaultOpen={running}>
      <ToolHeader type="tool-fetch" state={running ? "input-streaming" : "output-available"} />
      <ToolContent>结果</ToolContent>
    </Tool>
  );
  const { rerender } = render(view(true));
  const trigger = screen.getByRole("button", { name: /fetch/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(trigger);
  rerender(view(false));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  rerender(view(true));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("a user's reasoning disclosure choice survives streaming updates", () => {
  const view = (streaming: boolean) => (
    <Reasoning isStreaming={streaming}>
      <ReasoningTrigger />
      <ReasoningContent>过程摘要</ReasoningContent>
    </Reasoning>
  );
  const { rerender } = render(view(true));
  const trigger = screen.getByRole("button", { name: "思考中… 0 秒" });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(trigger);
  rerender(view(true));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  rerender(view(false));
  fireEvent.click(trigger);
  rerender(view(true));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
});

test("reasoning labels show elapsed time only for an observed streaming interval", () => {
  vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  try {
    const view = (streaming: boolean) => (
      <Reasoning isStreaming={streaming}>
        <ReasoningTrigger />
        <ReasoningContent>摘要</ReasoningContent>
      </Reasoning>
    );
    const { rerender, unmount } = render(view(false));
    const button = screen.getByRole("button", { name: "思考过程" });
    rerender(view(true));
    expect(button.textContent).toBe("思考中… 0 秒");
    fireEvent.click(button);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(button.textContent).toBe("思考中… 5 秒");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    rerender(view(false));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(button.textContent).toBe("思考了 5 秒");
    rerender(view(true));
    expect(button.textContent).toBe("思考中… 0 秒");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("approval actions appear only while waiting and keep the user's decision", () => {
  const approve = vi.fn();
  const view = (state: "approval-requested" | "approval-responded") => (
    <Confirmation
      state={state}
      approval={{ id: "approval", ...(state === "approval-responded" ? { approved: true } : {}) }}
    >
      <ConfirmationRequest>
        <ConfirmationTitle>允许写入？</ConfirmationTitle>
      </ConfirmationRequest>
      <ConfirmationActions>
        <ConfirmationAction onClick={approve}>允许</ConfirmationAction>
      </ConfirmationActions>
    </Confirmation>
  );
  const { rerender } = render(view("approval-requested"));
  fireEvent.click(screen.getByRole("button", { name: "允许" }));
  expect(approve).toHaveBeenCalledTimes(1);
  rerender(view("approval-responded"));
  expect(screen.queryByRole("button", { name: "允许" })).toBeNull();
});

test("file actions are independent of file selection", () => {
  const select = vi.fn();
  const download = vi.fn();
  render(
    <FileTree onSelect={select}>
      <FileTreeFolder name="src" defaultOpen>
        <FileTreeFile path="src/main.ts" actions={<button onClick={download}>下载</button>} />
      </FileTreeFolder>
    </FileTree>,
  );
  fireEvent.click(screen.getByRole("button", { name: "下载" }));
  expect(download).toHaveBeenCalledTimes(1);
  expect(select).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "main.ts" }));
  expect(select).toHaveBeenCalledWith("src/main.ts");
  expect(screen.getByRole("button", { name: "main.ts" }).getAttribute("aria-pressed")).toBe("true");
});

test("failed suites expand to the failure details", () => {
  render(
    <TestResults
      suites={[
        { id: "s", name: "套件", tests: [{ id: "t", name: "失败测试", status: "failed", error: "期望值不匹配" }] },
      ]}
    />,
  );
  expect(isInaccessible(screen.getByText("期望值不匹配"))).toBe(false);
  expect(screen.getByRole("button", { name: /1 项失败/ }).getAttribute("aria-expanded")).toBe("true");
});

test("test results expand when a running suite transitions to failure", () => {
  const view = render(
    <TestResults suites={[{ id: "s", name: "套件", tests: [{ id: "t", name: "测试", status: "running" }] }]} />,
  );
  expect(screen.getByRole("button", { name: /0 项失败/ }).getAttribute("aria-expanded")).toBe("false");
  view.rerender(
    <TestResults
      suites={[{ id: "s", name: "套件", tests: [{ id: "t", name: "测试", status: "failed", error: "期望值不匹配" }] }]}
    />,
  );
  expect(screen.getByRole("button", { name: /1 项失败/ }).getAttribute("aria-expanded")).toBe("true");
  expect(isInaccessible(screen.getByText("期望值不匹配"))).toBe(false);
});
