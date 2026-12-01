import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";

import { ChatTodoListCard } from "./ChatTodoListCard";

test("active plan summarizes the current step and progress and remains collapsible", () => {
  render(
    <ChatTodoListCard
      todos={[
        { id: "done", content: "安装 Base UI", status: "completed" },
        { id: "current", content: "替换组件导入", status: "in_progress" },
        { id: "next", content: "运行类型检查", status: "pending" },
      ]}
    />,
  );

  const trigger = screen.getByRole("button", { name: /计划：替换组件导入.*1\/3 已完成/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("安装 Base UI")).toBeTruthy();
  expect(screen.getByText("运行类型检查")).toBeTruthy();

  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("settled plan exposes failures and cancellations in its compact summary", () => {
  render(
    <ChatTodoListCard
      todos={[
        { id: "done", content: "完成迁移", status: "completed" },
        { id: "cancelled", content: "跳过旧适配器", status: "cancelled" },
        { id: "failed", content: "运行类型检查", status: "in_progress", deliverable: "artifact" },
      ]}
      deliverableCompletion={{ artifact: ["error"], image: [], video: [] }}
    />,
  );

  expect(screen.getByRole("button", { name: /计划：运行类型检查.*1\/3 已完成 · 1 已取消 · 1 失败/ })).toBeTruthy();
});
