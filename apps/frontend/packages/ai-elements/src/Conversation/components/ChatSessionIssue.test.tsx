import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { ChatSessionIssue } from "./ChatSessionIssue";

test("a terminal message stays verbatim and does not offer another request", () => {
  const message = "服务端返回的说明\n" + "<x>".repeat(900);
  const callbacks = { onRecover: vi.fn(), onRetry: vi.fn(), onStop: vi.fn() };
  const view = render(<ChatSessionIssue issue={{ kind: "session", message }} {...callbacks} />);
  expect(screen.getByRole("alert").textContent).toBe("本次生成失败" + message);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<ChatSessionIssue issue={{ kind: "session", message: "" }} {...callbacks} />);
  expect(screen.getByRole("alert").textContent).toBe("本次生成失败");
  expect(screen.queryByRole("button")).toBeNull();
});

test("recovery, retry and stop remain distinct actions", () => {
  const callbacks = { onRecover: vi.fn(), onRetry: vi.fn(), onStop: vi.fn() };
  const view = render(<ChatSessionIssue issue={{ kind: "connection", message: "连接断开" }} {...callbacks} />);
  fireEvent.click(screen.getByRole("button", { name: "恢复与同步" }));
  expect(callbacks.onRecover).toHaveBeenCalledOnce();
  expect(callbacks.onRetry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重试请求" }));
  expect(callbacks.onRetry).toHaveBeenCalledOnce();
  view.rerender(<ChatSessionIssue issue={{ kind: "cancel", message: "未收到确认" }} {...callbacks} />);
  expect(screen.queryByRole("button", { name: "重试请求" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试停止" }));
  expect(callbacks.onStop).toHaveBeenCalledOnce();
  expect(callbacks.onRecover).toHaveBeenCalledOnce();
});
