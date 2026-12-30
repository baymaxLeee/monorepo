import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { DesktopNewConversationPrompt } from "./DesktopNewConversationPrompt";

vi.stubGlobal(
  "ResizeObserver",
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
Element.prototype.scrollIntoView = vi.fn();

test("Desktop new conversation keeps the context bar separate from the editor", async () => {
  const onLocationChange = vi.fn();
  const onProjectChange = vi.fn();
  render(
    <DesktopNewConversationPrompt
      location="local"
      onLocationChange={onLocationChange}
      projects={["/projects/comer"]}
      project="/projects/comer"
      onProjectChange={onProjectChange}
      onCreateProject={vi.fn()}
      placeholder="随心输入"
      maxFiles={8}
      onSubmit={vi.fn()}
    />,
  );

  const contextBar = screen.getByTestId("desktop-new-conversation-context");
  const editor = screen.getByTestId("desktop-new-conversation-editor");
  expect(contextBar.className).toContain("mx-3.5");
  expect(contextBar.className).toContain("h-14");
  expect(contextBar.className).toContain("rounded-t-3xl");
  expect(contextBar.firstElementChild?.classList.contains("h-10")).toBe(true);
  expect(contextBar.contains(editor)).toBe(false);
  expect(contextBar.parentElement).toBe(editor.parentElement);
  const prompt = editor.querySelector(".prompt-input");
  expect(prompt?.className).toContain("[&>[data-slot=input-group]]:min-h-25");
  expect(prompt?.className).toContain("[&>[data-slot=input-group]]:rounded-4xl");
  expect(prompt?.className).toContain("[&_.prompt-input-prosemirror]:min-h-10!");
  expect(prompt?.className).toContain("[&_.prompt-input-footer]:mt-auto");
  expect(prompt?.className).toContain("[&_.prompt-input-footer]:pb-2!");
  const submit = await screen.findByRole("button", { name: "发送消息" });
  expect(submit.className).toContain("size-7");
  expect(submit.className).toContain("rounded-full");
  expect(submit.className).toContain("bg-foreground");
  expect(submit.className).toContain("text-background");
  expect(submit.className).not.toContain("bg-blue-600");
  expect(submit.querySelector("svg")?.classList.contains("size-3.5")).toBe(true);
  const locationTrigger = screen.getByRole("combobox", { name: "执行位置" });
  expect(locationTrigger.textContent).toContain("此计算机");
  const projectTrigger = screen.getByRole("combobox", { name: "选择项目" });
  expect(projectTrigger.textContent).toContain("comer");
  expect(screen.queryByRole("button", { name: "更多会话选项" })).toBeNull();

  fireEvent.click(locationTrigger);
  const cloudOption = await screen.findByRole("option", { name: /云端/ });
  expect(cloudOption.textContent).toContain("默认环境");
  expect(cloudOption.closest('[data-side="top"]')).toBeTruthy();
  fireEvent.pointerDown(cloudOption, { pointerType: "mouse" });
  fireEvent.click(cloudOption, { pointerType: "mouse" });
  expect(onLocationChange).toHaveBeenCalledWith("cloud");

  fireEvent.click(projectTrigger);
  const projectSearch = await screen.findByPlaceholderText("搜索项目");
  expect(projectSearch.closest('[data-side="top"]')).toBeTruthy();
  expect(screen.queryByText("/projects/comer")).toBeNull();
  expect(screen.queryByText("项目")).toBeNull();
  expect(screen.getAllByText("comer")).toHaveLength(2);
  fireEvent.change(projectSearch, { target: { value: "absent" } });
  expect(screen.queryByRole("option", { name: "comer" })).toBeNull();
});

test("keeps the editor writable but freezes its creation context while submitting", () => {
  render(
    <DesktopNewConversationPrompt
      contextDisabled
      location="local"
      onLocationChange={vi.fn()}
      projects={["/projects/comer"]}
      project="/projects/comer"
      onProjectChange={vi.fn()}
      onCreateProject={vi.fn()}
      placeholder="随心输入"
      maxFiles={8}
      onSubmit={vi.fn()}
    />,
  );

  expect((screen.getByRole("combobox", { name: "执行位置" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("combobox", { name: "选择项目" }) as HTMLButtonElement).disabled).toBe(true);
  expect(
    screen.getByTestId("desktop-new-conversation-editor").querySelector(".prompt-input")?.getAttribute("aria-disabled"),
  ).toBeNull();
});

test("marks local execution unavailable when the native host cannot provide it", async () => {
  render(
    <DesktopNewConversationPrompt
      localAvailable={false}
      location="cloud"
      onLocationChange={vi.fn()}
      projects={[]}
      project={null}
      onProjectChange={vi.fn()}
      onCreateProject={vi.fn()}
      placeholder="随心输入"
      maxFiles={8}
      onSubmit={vi.fn()}
    />,
  );

  const trigger = screen.getByRole("combobox", { name: "执行位置" });
  expect(trigger.textContent).toBe("云端");
  fireEvent.click(trigger);
  const localOption = await screen.findByRole("option", { name: "此计算机（不可用）" });
  expect(localOption.getAttribute("aria-disabled")).toBe("true");
});
