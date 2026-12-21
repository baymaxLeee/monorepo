import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { MemoryPanel } from "./MemoryPanel";

const api = vi.hoisted(() => ({ listMemoryDocuments: vi.fn(), deleteMemoryDocument: vi.fn() }));
vi.mock("@repo/api/chat", () => api);

test("renders untrusted text literally and confirms deletion against exactly the displayed version", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.listMemoryDocuments
    .mockResolvedValueOnce({
      memories: [
        {
          slot: "personal",
          version: "v1",
          content: "<!-- memory-file-v1 lastAllocatedIndex=0 -->\n0: <script>hello</script>\n",
        },
      ],
    })
    .mockResolvedValue({ memories: [] });
  api.deleteMemoryDocument.mockResolvedValue({ deleted: true });
  render(
    <QueryClientProvider client={client}>
      <MemoryPanel open />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("0: <script>hello</script>")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "清除个人记忆" }));
  expect(api.deleteMemoryDocument).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "确认清除本组" }));
  await waitFor(() => expect(api.deleteMemoryDocument).toHaveBeenCalledWith("v1", { skipErrorNotify: true }));
  expect(await screen.findByText("还没有云端记忆。")).toBeTruthy();
  client.clear();
});
