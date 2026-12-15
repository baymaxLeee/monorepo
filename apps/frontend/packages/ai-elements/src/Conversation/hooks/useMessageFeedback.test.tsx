type MessageRating = "up" | "down";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode } from "react";
import { test, expect, vi } from "vitest";

import { useMessageFeedback } from "./useMessageFeedback";

test.each(["local", "cloud"] as const)(
  "%s ratings survive a fresh query client and a withdrawn vote stays cleared",
  async (mode) => {
    const rows: Record<string, MessageRating> = {};
    const store = {
      list: async () => ({ ratings: { ...rows } }),
      set: vi.fn(async (id: string, rating: MessageRating | null) => {
        if (rating) rows[id] = rating;
        else delete rows[id];
      }),
    };
    const mount = () => {
      const client = new QueryClient();
      return renderHook(() => useMessageFeedback(mode, "thread", store), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
    };
    const first = mount();
    await waitFor(() => expect(first.result.current.query.isSuccess).toBe(true));
    await act(() => first.result.current.save("answer", "up"));
    expect(store.set).toHaveBeenCalledWith("answer", "up");
    first.unmount();
    const second = mount();
    await waitFor(() => expect(second.result.current.query.data?.ratings.answer).toBe("up"));
    await act(() => second.result.current.save("answer", "down"));
    await act(() => second.result.current.save("answer", null));
    expect(store.set).toHaveBeenLastCalledWith("answer", null);
    second.unmount();
    const third = mount();
    await waitFor(() => expect(third.result.current.query.data?.ratings).toEqual({}));
  },
);
