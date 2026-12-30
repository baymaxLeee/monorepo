import { fireEvent, isInaccessible, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { ChatTerminalTool } from "../Conversation/components/ChatTerminalTool";
import { Terminal } from "./terminal";

const highlight = vi.hoisted(() => vi.fn((text: string) => text.split("\n")));
vi.mock("@repo/design-system/use-highlighted-code", () => ({ useHighlightedCode: highlight }));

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
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(highlight).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  expect(highlight).toHaveBeenCalledWith("日志 1\n日志 2", "ansi");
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
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const view = render(<Terminal command="long-job" output={output} open />);
  await waitFor(() => {
    const mounted = view.container.querySelectorAll("[data-terminal-line]");
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThan(100);
  });
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(output));
  expect(view.container.textContent).not.toContain("log 2000");
});

test("streaming follows the tail only until the reader scrolls back, then resumes at the tail", async () => {
  const lines = Array.from({ length: 100 }, (_, index) => `log ${index + 1}`);
  const view = (lineCount: number) => (
    <Terminal command="stream" output={lines.slice(0, lineCount).join("\n")} isStreaming open />
  );
  const rendered = render(view(80));
  const log = rendered.container.querySelector<HTMLPreElement>('[data-slot="code-block-content"]')!;
  let scrollHeight = 1_600;
  Object.defineProperties(log, {
    clientHeight: { configurable: true, value: 256 },
    scrollHeight: { configurable: true, get: () => scrollHeight },
    scrollTo: {
      configurable: true,
      value: ({ top }: ScrollToOptions) => {
        log.scrollTop = top ?? 0;
        fireEvent.scroll(log);
      },
    },
  });
  await waitFor(() => expect(log.scrollTop).toBe(1_344));
  expect(screen.getByText("log 80")).toBeTruthy();

  scrollHeight = 1_620;
  rendered.rerender(view(81));
  await waitFor(() => expect(log.scrollTop).toBe(1_364));
  log.scrollTop = 200;
  fireEvent.scroll(log);
  scrollHeight = 1_640;
  rendered.rerender(view(82));
  expect(log.scrollTop).toBe(200);

  log.scrollTop = 1_384;
  fireEvent.scroll(log);
  scrollHeight = 1_660;
  rendered.rerender(view(83));
  await waitFor(() => expect(log.scrollTop).toBe(1_404));
  expect(screen.getByText("log 83")).toBeTruthy();
});

test("a bash call stays compact through completion", async () => {
  const view = render(<ChatTerminalTool input={{ command: "test" }} output={{ output: "running" }} running />);
  const trigger = await screen.findByRole("button", { name: /test.*执行中/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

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

test("nested terminal calls retain the actual tool name", async () => {
  render(<ChatTerminalTool toolName="write_stdin" nested input={{ command: "input" }} output={undefined} running />);
  expect(await screen.findByRole("button", { name: /write_stdin input.*执行中/ })).toBeTruthy();
});
