import { listMessageFeedback, setMessageFeedback, type MessageRating } from "@repo/api/chat";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode } from "react";
import { test, expect, vi } from "vitest";

import { useMessageFeedback } from "./useMessageFeedback";

vi.mock("@repo/api/chat", () => ({ listMessageFeedback: vi.fn(), setMessageFeedback: vi.fn() }));

test.each(["local", "cloud"] as const)(
  "%s ratings survive a fresh query client and a withdrawn vote stays cleared",
  async (mode) => {
    const rows: Record<string, MessageRating> = {};
    vi.mocked(listMessageFeedback).mockImplementation(async () => ({ ratings: { ...rows } }));
    vi.mocked(setMessageFeedback).mockImplementation(async (_mode, _thread, { message_id, rating }) => {
      if (rating === "clear") delete rows[message_id];
      else rows[message_id] = rating;
    });
    const verify = vi.fn(async () => {});
    const mount = () => {
      const client = new QueryClient();
      return renderHook(() => useMessageFeedback(mode, "thread", verify), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
    };
    const first = mount();
    await waitFor(() => expect(first.result.current.query.isSuccess).toBe(true));
    await act(() => first.result.current.save("answer", "up"));
    expect(verify).toHaveBeenCalledWith("answer");
    first.unmount();
    const second = mount();
    await waitFor(() => expect(second.result.current.query.data?.ratings.answer).toBe("up"));
    await act(() => second.result.current.save("answer", "down"));
    await act(() => second.result.current.save("answer", null));
    expect(setMessageFeedback).toHaveBeenLastCalledWith(
      mode,
      "thread",
      { message_id: "answer", rating: "clear" },
      expect.anything(),
    );
    second.unmount();
    const third = mount();
    await waitFor(() => expect(third.result.current.query.data?.ratings).toEqual({}));
  },
);
