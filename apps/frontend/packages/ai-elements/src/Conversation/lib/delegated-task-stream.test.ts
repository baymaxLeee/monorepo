import { expect, test, vi } from "vitest";

import type { ConversationHost } from "./session-host";

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("@repo/api", () => ({
  authFetch,
  conversationDelegatedTreeStreamUrl: (id: string) => `/conversations/${id}/agents/stream`,
}));

import { AgentTreeStream, childStreamKey } from "./agent-tree-stream";
import type { ChatUIMessage } from "./chat-message";
import { followDelegatedTaskStream, type DelegatedTaskStreamFrame } from "./delegated-task-stream";

type LocalBridge = Extract<ConversationHost, { kind: "local" }>["bridge"];
type LocalStream = Awaited<ReturnType<LocalBridge["openDelegatedTaskStream"]>>;
type LocalFrame = LocalStream["frame"];

function frame(
  cursor: number,
  status: DelegatedTaskStreamFrame["status"] = "working",
): DelegatedTaskStreamFrame & LocalFrame {
  return { childSessionId: "child", cursor, status, messages: [], interactionBindings: [] };
}

const messages: ChatUIMessage[] = [
  {
    id: "spawn",
    role: "assistant",
    parts: [
      {
        type: "tool-spawn_agent",
        toolCallId: "call",
        state: "output-available",
        input: { task_name: "worker" },
        output: { taskId: "task" },
      },
    ],
  },
];

function eventStream(...frames: DelegatedTaskStreamFrame[]) {
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify({ taskId: "task", name: "worker", frame })}\n\n`).join(""),
  );
}

test("a cloud reconnect replays snapshots without rolling back a source's cursor", async () => {
  authFetch.mockReset();
  authFetch.mockResolvedValueOnce(eventStream(frame(2)));
  authFetch.mockResolvedValueOnce(eventStream(frame(1), frame(2), frame(3, "ended")));
  const tree = new AgentTreeStream({ kind: "cloud" }, "root");
  const seen: number[] = [];
  tree.subscribe(() => {
    const cursor = tree.getSnapshot().get(childStreamKey("task"))?.frame?.cursor;
    if (cursor !== undefined) seen.push(cursor);
  });
  try {
    tree.observe(messages);
    await vi.waitFor(() => expect(seen).toEqual([2, 3]));
    expect(authFetch.mock.calls.map(([url]) => url)).toEqual([
      "/conversations/root/agents/stream",
      "/conversations/root/agents/stream",
    ]);
  } finally {
    tree.dispose();
  }
});

test("Desktop child stream closes a subscription when abort wins the open race", async () => {
  let resolveOpen!: (value: LocalStream) => void;
  const bridge = {
    subscribe: vi.fn(() => vi.fn()),
    openDelegatedTaskStream: vi.fn(
      () =>
        new Promise<LocalStream>((resolve) => {
          resolveOpen = resolve;
        }),
    ),
    closeDelegatedTaskStream: vi.fn(async () => {}),
  };
  const stop = new AbortController();
  const following = followDelegatedTaskStream(
    { kind: "local", bridge },
    "conversation",
    "task",
    undefined,
    vi.fn(),
    stop.signal,
  );
  stop.abort();
  resolveOpen({ subscriptionId: "subscription", frame: frame(1) });
  await following;
  expect(bridge.closeDelegatedTaskStream).toHaveBeenCalledWith("subscription");
});

test("Desktop child stream closes immediately after an ended initial frame", async () => {
  const bridge = {
    subscribe: vi.fn(() => vi.fn()),
    openDelegatedTaskStream: vi.fn(async () => ({ subscriptionId: "subscription", frame: frame(4, "ended") })),
    closeDelegatedTaskStream: vi.fn(async () => {}),
  };
  await followDelegatedTaskStream(
    { kind: "local", bridge },
    "conversation",
    "task",
    undefined,
    vi.fn(),
    new AbortController().signal,
  );
  expect(bridge.closeDelegatedTaskStream).toHaveBeenCalledWith("subscription");
});

test("a failed child subscription stays stopped until retry and then exposes its first frame", async () => {
  authFetch.mockReset();
  authFetch
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(eventStream(frame(1, "ended")));
  const tree = new AgentTreeStream({ kind: "cloud" }, "root");
  const key = childStreamKey("task");
  try {
    tree.observe([{ ...messages[0]!, metadata: { fork: { conversationId: "original", messageId: "spawn" } } }]);
    expect(authFetch).not.toHaveBeenCalled();
    tree.observe(messages);
    await vi.waitFor(() => expect(tree.getSnapshot().get(key)?.error).toContain("404"));
    tree.observe(messages);
    expect(authFetch).toHaveBeenCalledTimes(1);
    tree.getSnapshot().get(key)?.retry?.();
    await vi.waitFor(() => expect(tree.getSnapshot().get(key)?.frame?.status).toBe("ended"));
    expect(authFetch).toHaveBeenCalledTimes(2);
  } finally {
    tree.dispose();
  }
});
