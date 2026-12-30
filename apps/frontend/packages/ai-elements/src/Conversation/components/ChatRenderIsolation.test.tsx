import { Message, MessageContent } from "@repo/ai-elements";
import type * as AiElements from "@repo/ai-elements";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";
import { ChatCitedResponse } from "./ChatCitedResponse";
import { ChatMessageView, createStableMessageViewProjection, type ChatMessageViewProps } from "./ChatMessageView";

const renders = vi.hoisted(() => ({ fileLink: vi.fn(), sources: vi.fn(), toolPart: vi.fn() }));

vi.mock("../../FileTag", () => ({
  FileLink: ({ title }: { title?: string }) => {
    renders.fileLink(title);
    return <span>{title}</span>;
  },
}));

vi.mock("@repo/ai-elements", async (original) => {
  const actual = await original<typeof AiElements>();
  return {
    ...actual,
    Sources: (props: AiElements.SourcesProps) => {
      renders.sources();
      return <actual.Sources {...props} />;
    },
  };
});

vi.mock("./ChatToolPart", () => ({
  ChatToolPart: ({ part }: { part: { toolCallId: string } }) => {
    renders.toolPart(part.toolCallId);
    return <div data-testid={`tool-${part.toolCallId}`} />;
  },
}));

const props: Omit<ChatMessageViewProps, "message"> = {
  conversationId: "conversation",
  streaming: true,
  busy: true,
};

test("text deltas do not update an unchanged sibling tool part", async () => {
  const tool = {
    type: "tool-bash",
    toolCallId: "bash",
    state: "output-available",
    input: { command: "test" },
    output: { output: "done", exit_code: 0 },
  } as const;
  const message = (text: string): ChatUIMessage => ({
    id: "reply",
    role: "assistant",
    parts: [{ ...tool }, { type: "text", text, state: "streaming" }],
  });

  const view = render(<ChatMessageView {...props} message={message("first")} />);
  await screen.findByTestId("tool-bash");
  renders.toolPart.mockClear();

  for (let index = 0; index < 5; index++) {
    view.rerender(<ChatMessageView {...props} message={message(`delta ${index}`)} />);
  }

  expect(renders.toolPart).not.toHaveBeenCalled();
});

test("feedback updates do not rerender a completed source list", async () => {
  const source = {
    type: "source-url",
    sourceId: "docs",
    url: "https://example.com/docs",
    title: "Docs",
  } as const;
  const message: ChatUIMessage = {
    id: "reply",
    role: "assistant",
    parts: [{ ...source }, { type: "text", text: "answer" }],
  };

  const view = render(<ChatMessageView {...props} message={message} streaming={false} busy={false} rating="up" />);
  await screen.findByText("查看 1 个来源");
  renders.sources.mockClear();
  view.rerender(<ChatMessageView {...props} message={message} streaming={false} busy={false} rating="down" />);

  expect(renders.sources).not.toHaveBeenCalled();
});

test("text deltas do not update file consumers in completed Markdown blocks", async () => {
  const onOpenWorkspaceFile = vi.fn();
  const text = (suffix: string) => `[报告](./report.md)\n\n${suffix}`;
  const view = render(
    <ChatCitedResponse
      streaming
      text={text("first")}
      sources={[]}
      workspaceRoot="/workspace"
      onOpenWorkspaceFile={onOpenWorkspaceFile}
    />,
  );
  await screen.findByText("报告");
  renders.fileLink.mockClear();

  for (let index = 0; index < 5; index++) {
    view.rerender(
      <ChatCitedResponse
        streaming
        text={text(`delta ${index}`)}
        sources={[]}
        workspaceRoot="/workspace"
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />,
    );
  }

  expect(renders.fileLink).not.toHaveBeenCalled();
});

test("text deltas through the production message part keep Markdown file consumers stable", async () => {
  const onOpenWorkspaceFile = vi.fn();
  const message = (suffix: string): ChatUIMessage => ({
    id: "reply",
    role: "assistant",
    parts: [{ type: "text", text: `[报告](./report.md)\n\n${suffix}`, state: "streaming" }],
  });
  const view = render(
    <ChatMessageView
      {...props}
      message={message("first")}
      workspaceRoot="/workspace"
      onOpenWorkspaceFile={onOpenWorkspaceFile}
    />,
  );
  await screen.findByText("报告");
  renders.fileLink.mockClear();

  for (let index = 0; index < 5; index++) {
    view.rerender(
      <ChatMessageView
        {...props}
        message={message(`delta ${index}`)}
        workspaceRoot="/workspace"
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />,
    );
  }

  expect(renders.fileLink).not.toHaveBeenCalled();
});

test("the stable projection reuses equivalent files but invalidates added and changed sources", () => {
  const project = createStableMessageViewProjection();
  const message = (parts: ChatUIMessage["parts"]): ChatUIMessage => ({ id: "reply", role: "assistant", parts });
  const file = {
    type: "data-file" as const,
    id: "f".repeat(32),
    data: {
      file_id: "f".repeat(32),
      filename: "report.md",
      title: "报告",
      workspace_path: "/workspace/report.md",
      media_type: "text/markdown",
      etag: "v1",
      updated: false,
    },
  };
  const source = {
    type: "source-url" as const,
    sourceId: "docs",
    url: "https://example.com/docs",
    title: "Docs",
  };
  const first = project(message([file]));
  expect(project(message([structuredClone(file)]))).toBe(first);
  expect(project(message([structuredClone(file), source]))).not.toBe(first);
  const withSource = project(message([structuredClone(file), source]));
  expect(project(message([structuredClone(file), { ...source, title: "Updated" }]))).not.toBe(withSource);
});

test("assistant content uses the shared message body without an extra layout wrapper", () => {
  const view = render(
    <Message from="assistant">
      <MessageContent>
        <span data-testid="content" />
      </MessageContent>
    </Message>,
  );

  const body = view.container.querySelector('[data-slot="message-content"]');
  expect(body?.firstElementChild).toBe(screen.getByTestId("content"));
});

test("branch selection wraps and remains controlled by the selected conversation leaf", async () => {
  const onSelectBranch = vi.fn(async () => {});
  const message: ChatUIMessage = { id: "reply", role: "assistant", parts: [{ type: "text", text: "answer" }] };
  render(
    <ChatMessageView
      {...props}
      message={message}
      streaming={false}
      busy={false}
      branch={{
        parent_message_id: "parent",
        selected_message_id: "reply",
        candidates: [
          { message_id: "reply", leaf_message_id: "reply", role: "assistant", created_at: "2026-01-01" },
          { message_id: "reply-2", leaf_message_id: "reply-2", role: "assistant", created_at: "2026-01-02" },
          { message_id: "reply-3", leaf_message_id: "reply-3", role: "assistant", created_at: "2026-01-03" },
        ],
      }}
      onSelectBranch={onSelectBranch}
    />,
  );

  const selector = screen.getByLabelText("消息候选");
  expect(selector.querySelectorAll("span")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "上一个分支" }));
  expect(onSelectBranch).toHaveBeenCalledWith("reply-3");
  const next = screen.getByRole("button", { name: "下一个分支" });
  expect(next.matches(":disabled, [aria-disabled=true]")).toBe(true);
  await waitFor(() => expect(next.matches(":disabled, [aria-disabled=true]")).toBe(false));
  expect(screen.getByText("1 / 3")).toBeTruthy();
  fireEvent.click(next);
  await waitFor(() => expect(onSelectBranch).toHaveBeenLastCalledWith("reply-2"));
});
