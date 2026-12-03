import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";

import { ChatSubagents, ChildTaskTrace } from "./ChatSubagents";

test("spawn is pending until the child starts", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-spawn_agent",
        toolCallId: "spawn",
        input: { task_name: "research" },
        state: "input-available",
      }}
    />,
  );
  expect(screen.getByRole("button", { name: "spawn_agent · 待执行" })).toBeTruthy();
});

test("a successful empty list of tasks completes", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-list_agents",
        toolCallId: "list",
        input: {},
        state: "output-available",
        output: { tasks: [] },
      }}
    />,
  );
  expect(screen.getByRole("button", { name: "list_agents · 已完成" })).toBeTruthy();
});

test("a developer task renders the model, steps, tool activity and final report", () => {
  render(
    <ChildTaskTrace
      name="review"
      message="检查并运行测试"
      trace={{
        name: "review",
        status: "completed",
        model: "test-model",
        steps: 2,
        tools: [
          {
            id: "tool",
            name: "bash",
            label: "Run focused tests",
            status: "completed",
            input: { command: "pnpm test" },
            output: { exitCode: 0 },
            error: "",
          },
        ],
        report: "测试通过",
        error: "",
      }}
    />,
  );
  expect(screen.getByText(/review · 已完成 · 2 步/)).toBeTruthy();
  expect(screen.getByText("Run focused tests")).toBeTruthy();
  expect(screen.getByText("查看调用内容")).toBeTruthy();
  expect(screen.getByText("测试通过")).toBeTruthy();
});
