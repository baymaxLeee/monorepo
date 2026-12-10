import { act, renderHook } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import {
  type InteractionPresentationBinding,
  useInteractionResponseController,
} from "./useInteractionResponseController";

const binding: InteractionPresentationBinding = {
  sourceSessionId: "session",
  assistantMessageId: "assistant",
  toolCallId: "call",
  interactionId: "interaction",
  subjectRevision: 3,
  idempotencyKey: "response-once",
  status: "open",
  request: { kind: "question", prompt: "Continue?" },
};

test("submits structured interaction data without assistant-message fields", async () => {
  const submitInteractionResponse = vi.fn(async () => {});
  const view = renderHook(() =>
    useInteractionResponseController({
      conversationId: "conversation",
      bindings: [binding],
      submitInteractionResponse,
    }),
  );

  await act(() =>
    view.result.current.submit(binding, {
      data: { answers: { scope: { answers: ["云端"] } } },
    }),
  );

  expect(submitInteractionResponse).toHaveBeenCalledWith({
    sourceSessionId: "session",
    interactionId: "interaction",
    subjectRevision: 3,
    idempotencyKey: "response-once",
    value: { data: { answers: { scope: { answers: ["云端"] } } } },
  });
});

test("admits one response while duplicate clicks are in flight", async () => {
  let release!: () => void;
  const submitInteractionResponse = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const view = renderHook(() =>
    useInteractionResponseController({
      conversationId: "conversation",
      bindings: [binding],
      submitInteractionResponse,
    }),
  );

  let first!: Promise<boolean>;
  let duplicate!: Promise<boolean>;
  act(() => {
    first = view.result.current.submit(binding, { text: "继续" });
    duplicate = view.result.current.submit(binding, { text: "继续" });
  });
  expect(view.result.current.responseStateFor("assistant", "call")).toBe("submitting");
  expect(await duplicate).toBe(false);
  expect(submitInteractionResponse).toHaveBeenCalledOnce();
  release();
  await act(() => first);
  expect(view.result.current.responseStateFor("assistant", "call")).toBe("accepted");
  expect(view.result.current.canSubmit(binding)).toBe(false);
});

test("does not submit a missing, settled, or replaced exact binding", async () => {
  const submitInteractionResponse = vi.fn(async () => {});
  const { result, rerender } = renderHook(
    ({ bindings }: { bindings: InteractionPresentationBinding[] }) =>
      useInteractionResponseController({ conversationId: "conversation", bindings, submitInteractionResponse }),
    { initialProps: { bindings: [] as InteractionPresentationBinding[] } },
  );

  expect(await result.current.submit(binding, { text: "missing" })).toBe(false);
  rerender({ bindings: [{ ...binding, status: "settled" }] });
  expect(await result.current.submit(binding, { text: "settled" })).toBe(false);
  rerender({ bindings: [{ ...binding, subjectRevision: 4 }] });
  expect(await result.current.submit(binding, { text: "stale" })).toBe(false);
  expect(submitInteractionResponse).not.toHaveBeenCalled();
});

test("recovers an open interaction after switching sessions with the same response identity", async () => {
  const submitInteractionResponse = vi.fn(async () => {});
  const { result, rerender } = renderHook(
    ({ conversationId, bindings }: { conversationId: string; bindings: InteractionPresentationBinding[] }) =>
      useInteractionResponseController({ conversationId, bindings, submitInteractionResponse }),
    { initialProps: { conversationId: "conversation-a", bindings: [binding] } },
  );

  const firstConversation = result.current;
  await act(() => result.current.submit(binding, { optionId: "allow" }));
  expect(result.current.canSubmit(binding)).toBe(false);

  rerender({ conversationId: "conversation-b", bindings: [binding] });
  expect(await firstConversation.submit(binding, { optionId: "allow" })).toBe(false);
  rerender({ conversationId: "conversation-a", bindings: [binding] });

  await act(() => result.current.submit(binding, { optionId: "allow" }));
  expect(submitInteractionResponse).toHaveBeenCalledTimes(2);
  expect(submitInteractionResponse.mock.calls[1]).toEqual(submitInteractionResponse.mock.calls[0]);
});

test("keeps an accepted response collapsed until a different exact binding replaces it", async () => {
  const submitInteractionResponse = vi.fn(async () => true);
  const { result, rerender } = renderHook(
    ({ bindings }: { bindings: InteractionPresentationBinding[] }) =>
      useInteractionResponseController({ conversationId: "conversation", bindings, submitInteractionResponse }),
    { initialProps: { bindings: [binding] } },
  );

  await act(() => result.current.submit(binding, { text: "继续" }));
  expect(result.current.responseStateFor("assistant", "call")).toBe("accepted");

  rerender({ bindings: [] });
  expect(result.current.responseStateFor("assistant", "call")).toBe("accepted");

  const replacement = { ...binding, interactionId: "replacement", idempotencyKey: "replacement-response" };
  rerender({ bindings: [replacement] });
  expect(result.current.responseStateFor("assistant", "call")).toBe("idle");
  expect(result.current.canSubmit(replacement)).toBe(true);
});

test("retries a failed request with the exact same response identity", async () => {
  const submitInteractionResponse = vi
    .fn()
    .mockRejectedValueOnce(new Error("network unavailable"))
    .mockResolvedValueOnce(undefined);
  const view = renderHook(() =>
    useInteractionResponseController({
      conversationId: "conversation",
      bindings: [binding],
      submitInteractionResponse,
    }),
  );

  await act(async () => {
    await expect(view.result.current.submit(binding, { text: "继续" })).rejects.toThrow("network unavailable");
  });
  expect(view.result.current.responseStateFor("assistant", "call")).toBe("idle");
  await act(() => view.result.current.submit(binding, { text: "继续" }));

  expect(submitInteractionResponse).toHaveBeenCalledTimes(2);
  expect(submitInteractionResponse.mock.calls[1]).toEqual(submitInteractionResponse.mock.calls[0]);
});

test("responses with the same display and local identity remain independent across source Sessions", async () => {
  const sibling = { ...binding, sourceSessionId: "sibling" };
  const { result } = renderHook(() =>
    useInteractionResponseController({
      conversationId: "root",
      bindings: [binding, sibling],
      submitInteractionResponse: vi.fn(async () => true),
    }),
  );
  await act(() => result.current.submit(binding, { optionId: "allow" }));
  expect(result.current.responseStateFor("assistant", "call", binding)).toBe("accepted");
  expect(result.current.responseStateFor("assistant", "call", sibling)).toBe("idle");
  expect(result.current.canSubmit(sibling)).toBe(true);
});
