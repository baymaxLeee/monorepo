import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";

import { ChatSubagents } from "./ChatSubagents";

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
        output: { ok: true, status: "completed", data: { tasks: [] } },
      }}
    />,
  );
  expect(screen.getByRole("button", { name: "list_agents · 已完成" })).toBeTruthy();
});
