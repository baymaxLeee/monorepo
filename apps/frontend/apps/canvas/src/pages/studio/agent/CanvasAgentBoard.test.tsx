import type * as CanvasAPI from "@repo/api/canvas";
import {
  canvasBatchDeleteNodes,
  canvasUpdateNodePositions,
  canvasCreateNode,
  canvasUpdateNode,
  canvasConnectNodes,
  CanvasNodeStatus,
  CanvasNodeType,
  CanvasPort,
  type CanvasNode,
} from "@repo/api/canvas";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type * as XYFlow from "@xyflow/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { expect, test, vi } from "vitest";

import { CanvasBoard } from "../canvas/CanvasBoard";
import { createStudioStore, StudioStoreProvider } from "../store";
import { applyCanvasPatch, projectionFromSnapshot } from "../store/streamProjection";
import { createCanvasBridge } from "./bridge";
import { CanvasAgentSettings } from "./CanvasAgentSettings";
import { CanvasPermissionDialog } from "./CanvasPermissionDialog";

vi.mock("@repo/api/canvas", async (original) => ({
  ...(await original<typeof CanvasAPI>()),
  canvasBatchDeleteNodes: vi.fn(),
  canvasUpdateNodePositions: vi.fn(),
  canvasCreateNode: vi.fn(),
  canvasUpdateNode: vi.fn(),
  canvasConnectNodes: vi.fn(),
}));
vi.mock("../hooks/useStudioModels", () => ({ useStudioModels: () => ({ defaultImageModelId: "image" }) }));
vi.mock("../canvas/controls/CanvasBoardControls", () => ({ CanvasBoardControls: () => null }));
vi.mock("@xyflow/react", async (original) => ({
  ...(await original<typeof XYFlow>()),
  ReactFlow: ({ onInit, nodes, onNodesChange }: XYFlow.ReactFlowProps & { nodes: XYFlow.Node[] }) => {
    useEffect(() => onInit?.({ fitView: vi.fn() } as unknown as XYFlow.ReactFlowInstance), [onInit]);
    useEffect(() => {
      const changes = nodes
        .filter((item) => !item.measured)
        .map(({ id }) => ({
          id,
          type: "dimensions" as const,
          dimensions: { width: 200, height: 100 },
        }));
      if (changes.length) onNodesChange?.(changes);
    }, [nodes, onNodesChange]);
    return nodes.map(({ id, position }) => (
      <div key={id} data-testid={id}>
        {position.x},{position.y}
      </div>
    ));
  },
}));

const node: CanvasNode = {
  node_id: "note",
  canvas_id: "c",
  canvas_node_no: 1,
  name: "剧情",
  type: CanvasNodeType.TEXT,
  revision: 1,
  created_at: "",
  updated_at: "",
  created_by: "u",
  updated_by: "u",
  text: "开场",
  prompt: "",
  position: { position_x: 100, position_y: 120 },
  reference_status: 1,
  status: CanvasNodeStatus.READY,
  incoming_edges: [],
  preview_url: "https://example.test/signed-secret",
};

test("Canvas tools see the live projection and selection, confirm real commands and reject stale edits", async () => {
  const store = createStudioStore();
  const page = createCanvasBridge();
  const dispose = page.mount();
  let projection = projectionFromSnapshot({
    canvas: {
      canvas_id: "c",
      project_id: "p",
      name: "test",
      revision: 1,
      created_at: "",
      updated_at: "",
      created_by: "u",
      default_view: 1,
      stats: { canvas_node_count: 1, selected_video_duration_millis: 0 },
    },
    cursor: 1,
    nodes: [node],
    tasks: [],
    texts: [],
    archives: [],
    protected_node_ids: [],
  });
  store.getState().installProjection(projection);
  store.getState().setStudioView("canvas");
  function update(value: CanvasNode) {
    projection = applyCanvasPatch(projection, {
      protocol_version: 3,
      base_cursor: projection.cursor,
      cursor: projection.cursor + 1,
      occurred_at: "",
      request_id: "",
      action: "",
      operations: [{ kind: "node.upsert", key: value.node_id, node_id: value.node_id, node: value }],
    });
    store.getState().installProjection(projection);
  }
  const controller = new AbortController();
  const run = (action: string, ...args: unknown[]) =>
    page.execute("act", { steps: [{ ref: "当前画布", action, args }] }, controller);
  async function approve(pending: Promise<unknown>) {
    await waitFor(() => expect(page.snapshot().request).toBeTruthy());
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "允许一次" }));
      expect(await pending).toMatchObject({ ok: true });
    });
  }
  try {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/p/c"]}>
          <Routes>
            <Route
              path="/:projectId/:canvasId"
              element={
                <StudioStoreProvider store={store}>
                  <CanvasAgentSettings bridge={page} />
                  <CanvasPermissionDialog bridge={page} />
                  <CanvasBoard
                    onDeleteStoryboardDraft={vi.fn()}
                    onOpenStoryboardDraft={vi.fn()}
                    onRefreshGraph={vi.fn()}
                  />
                </StudioStoreProvider>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const snapshot = await page.execute("snapshot", {}, controller);
    expect(snapshot).toContainEqual(
      expect.objectContaining({
        component: "canvas-board",
        nodes: [expect.objectContaining({ id: "note", content: "开场", revision: 1 })],
      }),
    );
    expect(JSON.stringify(snapshot)).not.toContain("signed-secret");
    fireEvent.click(screen.getByRole("button", { name: /画布操作/ }));
    const permission = screen.getByLabelText("页面操作权限");
    fireEvent.change(permission, { target: { value: "read-only" } });
    expect(await run("renameNode", "note", 1, "不可保存")).toMatchObject({ ok: false });
    expect(canvasUpdateNode).not.toHaveBeenCalled();
    fireEvent.change(permission, { target: { value: "allow" } });
    expect(await run("deleteNode", "note")).toMatchObject({ ok: false });
    expect(page.snapshot().request).toBeNull();
    expect(canvasBatchDeleteNodes).not.toHaveBeenCalled();
    await act(async () => {
      expect(await run("selectNodes", ["note"])).toMatchObject({ ok: true });
    });
    expect(await page.execute("query", { kind: "canvas-board" }, controller)).toContainEqual(
      expect.objectContaining({ selected: ["note"] }),
    );
    expect(page.prepareContext()).toBeUndefined();
    fireEvent.click(screen.getByRole("checkbox", { name: /选中节点/ }));
    const context = page.prepareContext();
    expect(context?.text).toContain('["note"]');
    expect(context?.text).not.toContain("开场");
    act(() => context?.acknowledge());
    expect(page.prepareContext()).toBeUndefined();
    const stale = run("editContent", "note", 1, "过期内容");
    await waitFor(() => expect(page.snapshot().request).toBeTruthy());
    const revised = { ...node, text: "用户修改", revision: 2 };
    act(() => update(revised));
    fireEvent.click(await screen.findByRole("button", { name: "允许一次" }));
    expect(await stale).toMatchObject({ ok: false });
    expect(canvasUpdateNode).not.toHaveBeenCalled();
    vi.mocked(canvasUpdateNode).mockImplementationOnce(async (_p, _c, _id, patch) => {
      const saved = { ...revised, text: patch.text, revision: 3 };
      update(saved);
      return { canvas_node: saved };
    });
    await approve(run("editContent", "note", 2, "夜景"));
    expect(canvasUpdateNode).toHaveBeenCalledExactlyOnceWith(
      "p",
      "c",
      "note",
      expect.objectContaining({ text: "夜景" }),
      expect.anything(),
    );
    const image = { ...node, node_id: "image", name: "图片", type: CanvasNodeType.IMAGE_GENERATION };
    vi.mocked(canvasCreateNode).mockImplementationOnce(async () => {
      update(image);
      return { canvas_node: image, canvas_revision: 4 };
    });
    await approve(run("createNode", "imageGeneration", 500, 120));
    expect(canvasCreateNode).toHaveBeenCalledExactlyOnceWith(
      "p",
      "c",
      expect.objectContaining({ model_service_id: "image", position: { position_x: 500, position_y: 120 } }),
      expect.anything(),
    );
    vi.mocked(canvasConnectNodes).mockImplementationOnce(async () => {
      const target = {
        ...image,
        revision: 2,
        incoming_edges: [
          {
            edge_id: "e",
            source_node_id: "note",
            source_port: CanvasPort.OUTPUT,
            target_port: CanvasPort.REFERENCE_TEXT,
            target_order: 0,
          },
        ],
      };
      update(target);
      return { target_node: target, canvas_revision: 5 };
    });
    await approve(run("connectNodes", "note", "image"));
    expect(canvasConnectNodes).toHaveBeenCalledTimes(1);
    expect(await page.execute("snapshot", {}, controller)).toContainEqual(
      expect.objectContaining({
        nodes: [
          expect.objectContaining({ content: "夜景" }),
          expect.objectContaining({ inputs: [expect.objectContaining({ source: "note" })] }),
        ],
      }),
    );
    const barrier = Promise.withResolvers<void>();
    const queued = store.getState().enqueue(() => barrier.promise);
    const delayed = run("editContent", "note", 3, "已经排队的修改");
    fireEvent.click(await screen.findByRole("button", { name: "允许一次" }));
    await waitFor(() => expect(page.snapshot().request).toBeNull());
    act(() => update({ ...revised, revision: 4, text: "队列中的新内容" }));
    barrier.resolve();
    await queued;
    expect(await delayed).toMatchObject({ ok: false });
    expect(canvasUpdateNode).toHaveBeenCalledTimes(1);
    vi.mocked(canvasUpdateNodePositions).mockImplementationOnce(async (_p, _c, change) => {
      const moved = { ...image, revision: 3, position: change.items[0]!.position };
      update(moved);
      return { items: [moved] };
    });
    await approve(run("moveNode", "image", 2, 450, 330));
    expect(canvasUpdateNodePositions).toHaveBeenCalledTimes(1);
    expect(await page.execute("snapshot", {}, controller)).toContainEqual(
      expect.objectContaining({
        nodes: expect.arrayContaining([expect.objectContaining({ id: "image", x: 450, y: 330 })]),
      }),
    );
    vi.mocked(canvasUpdateNodePositions).mockRejectedValueOnce(new Error("save failed"));
    const failedLayout = run("arrangeNodes", ["note", "image"]);
    fireEvent.click(await screen.findByRole("button", { name: "允许一次" }));
    expect(await failedLayout).toMatchObject({ ok: false });
    expect(canvasUpdateNodePositions).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("image").textContent).toBe("450,330");
    const rejected = run("deleteNode", "image", 3);
    expect(await screen.findByText(/删除「图片」及其相关连线/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "拒绝" }));
    expect(await rejected).toMatchObject({ ok: false });
    const staleDelete = run("deleteNode", "image", 2);
    fireEvent.click(await screen.findByRole("button", { name: "允许一次" }));
    expect(await staleDelete).toMatchObject({ ok: false });
    expect(canvasBatchDeleteNodes).not.toHaveBeenCalled();
    vi.mocked(canvasBatchDeleteNodes).mockImplementationOnce(async () => {
      projection = applyCanvasPatch(projection, {
        protocol_version: 3,
        base_cursor: projection.cursor,
        cursor: projection.cursor + 1,
        occurred_at: "",
        request_id: "",
        action: "",
        operations: [{ kind: "node.remove", key: "image", node_id: "image" }],
      });
      store.getState().installProjection(projection);
      return { canvas_revision: projection.cursor };
    });
    await approve(run("deleteNode", "image", 3));
    expect(canvasBatchDeleteNodes).toHaveBeenCalledExactlyOnceWith(
      "p",
      "c",
      { node_ids: ["image"] },
      expect.anything(),
    );
    expect(await page.execute("snapshot", {}, controller)).toContainEqual(
      expect.objectContaining({ nodes: [expect.objectContaining({ id: "note" })] }),
    );
    const pending = run("renameNode", "note", 4, "取消");
    await waitFor(() => expect(page.snapshot().request).toBeTruthy());
    controller.abort();
    expect(await pending).toMatchObject({ ok: false });
    expect(canvasUpdateNode).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});
