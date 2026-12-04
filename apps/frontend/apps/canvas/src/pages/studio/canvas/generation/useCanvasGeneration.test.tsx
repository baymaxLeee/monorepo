import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";

import { canvasnode } from "@/domain";

import { CancelCanvasNodeGeneration, StartCanvasNodeGeneration } from "../../domain/generations";
import { createStudioStore, StudioStoreProvider } from "../../store";
import { useCanvasGeneration } from "./useCanvasGeneration";

vi.mock("../../domain/generations", () => ({
  StartCanvasNodeGeneration: vi.fn(),
  CancelCanvasNodeGeneration: vi.fn(),
}));
it("releases pending after a rejected command without writing formal state or leaking rejection", async () => {
  const store = createStudioStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <StudioStoreProvider store={store}>{children}</StudioStoreProvider>
  );
  const { result } = renderHook(() => useCanvasGeneration({ canvasId: "c", projectId: "p" }), { wrapper });
  const node = { NodeID: "n", Type: canvasnode.CanvasNodeType.TEXT_GENERATION } as canvasnode.CanvasNode;
  const before = store.getState().nodes;
  vi.mocked(StartCanvasNodeGeneration).mockRejectedValueOnce(new Error("command rejected"));
  await act(async () => {
    await expect(result.current.generateNode(node)).resolves.toBeUndefined();
  });
  expect(result.current.textGenerationWaitingNodeIDs.size).toBe(0);
  vi.mocked(CancelCanvasNodeGeneration).mockRejectedValueOnce(new Error("cancel rejected"));
  await act(async () => {
    await expect(result.current.cancelNodeGeneration({ ...node, ActiveTaskRunID: "t" })).resolves.toBeUndefined();
  });
  expect(store.getState().nodes).toBe(before);
});

it("atomically rejects duplicate generation commands in the same render", async () => {
  vi.mocked(StartCanvasNodeGeneration).mockClear();
  const store = createStudioStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <StudioStoreProvider store={store}>{children}</StudioStoreProvider>
  );
  const { result } = renderHook(() => useCanvasGeneration({ canvasId: "c", projectId: "p" }), { wrapper });
  const node = { NodeID: "n", Type: canvasnode.CanvasNodeType.TEXT_GENERATION } as canvasnode.CanvasNode;
  let resolve!: () => void;
  vi.mocked(StartCanvasNodeGeneration).mockImplementationOnce(
    () =>
      new Promise<{ TaskRunID: string }>((done) => {
        resolve = () => done({ TaskRunID: "task" });
      }),
  );

  await act(async () => {
    const first = result.current.generateNode(node);
    const duplicate = result.current.generateNode(node);
    await expect(duplicate).resolves.toBeUndefined();
    resolve();
    await first;
  });

  expect(StartCanvasNodeGeneration).toHaveBeenCalledTimes(1);
});
