import { fireEvent, isInaccessible, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { ChatTerminalTool } from "../Conversation/components/ChatTerminalTool";
import { Terminal } from "./terminal";

vi.mock("@repo/design-system/use-highlighted-code", () => ({
  useHighlightedCode: (text: string) => text.split("\n"),
}));

test("bash streams a compact status by default, with command and logs available on demand", () => {
  const command = "bash report.sh\necho finished";
  const view = (output: string, isStreaming: boolean) => (
    <Terminal command={command} output={output} isStreaming={isStreaming} exitCode={isStreaming ? undefined : 0} />
  );
  const { rerender } = render(view("", true));
  const trigger = screen.getByRole("button", { name: /bash report\.sh.*执行中/s });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("日志 1")).toBeNull();
  rerender(view("日志 1\n日志 2", true));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  expect(isInaccessible(screen.getByText("日志 2"))).toBe(false);
  expect(trigger.textContent).toContain(command);
  rerender(view("日志 1\n日志 2\n日志 3", false));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(isInaccessible(screen.getByText("日志 3"))).toBe(false);
});

test("a failed bash call exposes its failure status while details remain collapsible", () => {
  render(<Terminal command="bash report.sh" output="permission denied" exitCode={1} />);
  const trigger = screen.getByRole("button", { name: /失败（退出码 1）/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(isInaccessible(screen.getByText("permission denied"))).toBe(false);
});

test("a large open terminal mounts only the visible log window and keeps full-output copy", async () => {
  const output = Array.from({ length: 2_000 }, (_, index) => `log ${index + 1}`).join("\n");
  const view = render(<Terminal command="long-job" output={output} open />);
  await waitFor(() => {
    const mounted = view.container.querySelectorAll("[data-terminal-line]");
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThan(100);
  });
  expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
});

test("a bash call opens while running and closes on completion", async () => {
  const view = render(<ChatTerminalTool input={{ command: "test" }} output={{ output: "running" }} running />);
  const trigger = await screen.findByRole("button", { name: /test.*执行中/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");

  view.rerender(
    <ChatTerminalTool input={{ command: "test" }} output={{ output: "done", exit_code: 0 }} running={false} />,
  );
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.textContent).toContain("已完成");
  fireEvent.click(trigger);
  expect(screen.getByText("done")).toBeTruthy();
});

test("tool failure shows the reason and only reports an exit code supplied by the process", async () => {
  const props = { input: { command: "test" }, running: false };
  const view = render(<ChatTerminalTool {...props} output={undefined} errorText="审批恢复失败" />);
  const trigger = await screen.findByRole("button", { name: /test.*失败/ });
  expect(trigger.textContent).not.toContain("退出码");
  fireEvent.click(trigger);
  expect(screen.getByText("审批恢复失败")).toBeTruthy();
  view.rerender(
    <ChatTerminalTool
      {...props}
      output={{
        ok: false,
        status: "partial",
        error: { code: "bash_exit", message: "command failed", retryable: false },
        data: { exit_code: 17, output: "" },
      }}
    />,
  );
  expect(trigger.textContent).toContain("退出码 17");
});
