import { fireEvent, isInaccessible, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";

import { TestResults } from "./test-results";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "./tool";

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
  expect(trigger.querySelector(".lucide-chevron-down")).toBeTruthy();
  fireEvent.click(trigger);
  rerender(view(false));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.querySelector(".lucide-chevron-right")).toBeTruthy();
  rerender(view(true));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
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

test("long tool payloads have a bounded preview and do not mutate the result", () => {
  const large = "文".repeat(4080) + "tail";
  const view = render(
    <Tool defaultOpen>
      <ToolContent>
        <ToolOutput output={large} />
      </ToolContent>
    </Tool>,
  );
  expect(view.container.querySelector("pre")?.textContent).toBe("文".repeat(4000) + "\n…");
  expect(large.endsWith("tail")).toBe(true);
});
