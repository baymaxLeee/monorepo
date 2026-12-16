import { forkConversation } from "@repo/api/chat";
import { renderHook } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { useForkConversation } from "./useForkConversation";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@repo/api/chat", () => ({ forkConversation: vi.fn() }));
vi.mock("react-router-dom", () => ({ useNavigate: () => navigate }));

test("a fork reuses its request ID across double clicks and lost responses only until success", async () => {
  const fork = vi.mocked(forkConversation);
  fork.mockRejectedValueOnce(new Error("response lost")).mockResolvedValue({
    id: "fork",
    source_conversation_id: "source",
    source_message_id: "answer",
  });
  const { result } = renderHook(() => useForkConversation("source"));
  const first = result.current("answer");
  const second = result.current("answer");
  const clicks = await Promise.allSettled([first, second]);
  expect(clicks.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  expect(fork).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
  const requestId = fork.mock.calls[0]![1].request_id;
  expect(requestId).toMatch(/^[a-z0-9-]{8,64}$/i);
  await result.current("answer");
  expect(fork).toHaveBeenLastCalledWith(
    "source",
    { message_id: "answer", request_id: requestId },
    { skipErrorNotify: true },
  );
  expect(navigate).toHaveBeenCalledWith("/platform/chat/conversations/fork", {
    state: { refreshConversationHistory: true },
  });
  await result.current("answer");
  expect(fork.mock.calls[2]![1].request_id).not.toBe(requestId);
});
