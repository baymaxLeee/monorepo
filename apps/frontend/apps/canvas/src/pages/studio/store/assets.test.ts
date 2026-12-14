import { type CanvasNode, type CanvasPatchEvent } from "@repo/api/canvas";
import { expect, it } from "vitest";

import { createStudioStore } from ".";
import { applyCanvasPatch, projectionFromSnapshot } from "./streamProjection";

const node = (id: string): CanvasNode => ({
  node_id: id,
  canvas_id: "c",
  canvas_node_no: 0,
  name: id,
  type: 1,
  revision: 1,
  created_at: "",
  updated_at: "",
  created_by: "u",
  updated_by: "u",
  prompt: "",
  position: { position_x: 0, position_y: 0 },
  reference_status: 1,
  status: 1,
  incoming_edges: [],
});

it("keeps the store snapshot stable when selecting the active shot again", () => {
  const store = createStudioStore();
  const before = store.getState();
  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });

  store.getState().setActiveShot("");

  expect(store.getState()).toBe(before);
  expect(notifications).toBe(0);
  unsubscribe();
});

it("keeps edit drafts local while connected media and reviews follow SSE", () => {
  const store = createStudioStore();
  const source = { ...node("source"), asset_id: "asset" };
  const target = {
    ...node("target"),
    incoming_edges: [
      {
        edge_id: "edge",
        source_node_id: "source",
        source_port: 1 as const,
        target_port: 1 as const,
        target_order: 0,
      },
    ],
  };
  const initial = projectionFromSnapshot({
    canvas: {
      canvas_id: "c",
      project_id: "p",
      name: "test",
      revision: 1,
      created_at: "",
      updated_at: "",
      created_by: "u",
      default_view: 1,
      stats: { canvas_node_count: 0, selected_video_duration_millis: 0 },
    },
    cursor: 1,
    nodes: [source, target],
    tasks: [],
    texts: [],
    archives: [],
    protected_node_ids: [],
  });
  store.getState().installProjection(initial);
  store.getState().setActiveShot("target");
  store.getState().beginDraft("target");
  store
    .getState()
    .updateDraft("target", (items) => [
      ...items,
      { id: "draft-local", category: "image", title: "upload", description: "", syncStatus: "uploading" },
    ]);
  expect(store.getState().activeAssets.map((item) => item.id)).toEqual(["source", "draft-local"]);
  expect(store.getState().nodes).toHaveLength(2);

  const frame: CanvasPatchEvent = {
    protocol_version: 3,
    base_cursor: 1,
    cursor: 2,
    occurred_at: "",
    request_id: "",
    action: "",
    operations: [
      {
        kind: "node_reviews.upsert",
        key: "source",
        node_id: "source",
        node_reviews: {
          node_id: "source",
          asset_id: "asset",
          reviews: [{ package_id: "package", package_name: "review", status: 3, updated_at: "now" }],
        },
      },
    ],
  };
  store.getState().installProjection(applyCanvasPatch(initial, frame));
  expect(store.getState().activeAssets[0]?.reviews?.[0]?.Status).toBe(3);
  expect(store.getState().activeAssets[1]?.id).toBe("draft-local");
  expect(() =>
    applyCanvasPatch(initial, {
      ...frame,
      operations: [
        { ...frame.operations[0]!, node_reviews: { ...frame.operations[0]!.node_reviews!, asset_id: "different" } },
      ],
    }),
  ).toThrow();
  store.getState().clearDraft("target");
  expect(store.getState().activeAssets.map((item) => item.id)).toEqual(["source"]);
  expect(store.getState().activeAssets[0]?.reviews?.[0]?.Status).toBe(3);
});

it("keeps unrelated presentation and asset references stable across text deltas", () => {
  const store = createStudioStore();
  const initial = projectionFromSnapshot({
    canvas: {
      canvas_id: "c",
      project_id: "p",
      name: "test",
      revision: 1,
      created_at: "",
      updated_at: "",
      created_by: "u",
      default_view: 1,
      stats: { canvas_node_count: 2, selected_video_duration_millis: 0 },
    },
    cursor: 1,
    nodes: [node("streaming"), node("unrelated")],
    tasks: [
      {
        node_id: "streaming",
        task_run_id: "task",
        task_type: 1,
        status: 2,
        error_code: "",
        error_message: "",
        seedance_task_id: "",
      },
    ],
    texts: [],
    archives: [],
    protected_node_ids: [],
  });
  store.getState().installProjection(initial);
  const before = store.getState();

  store.getState().installProjection(
    applyCanvasPatch(initial, {
      protocol_version: 3,
      base_cursor: 1,
      cursor: 2,
      occurred_at: "",
      request_id: "",
      action: "",
      operations: [
        {
          kind: "text.append",
          key: "streaming",
          node_id: "streaming",
          text_delta: {
            node_id: "streaming",
            task_run_id: "task",
            content: "hello",
            start_offset: 0,
            end_offset: 5,
          },
        },
      ],
    }),
  );
  const after = store.getState();

  expect(after.nodesById.get("streaming")).not.toBe(before.nodesById.get("streaming"));
  expect(after.nodesById.get("unrelated")).toBe(before.nodesById.get("unrelated"));
  expect(after.assetDetails.get("unrelated")).toBe(before.assetDetails.get("unrelated"));
  expect(after.nodeSnapshots.get("unrelated")).toBe(before.nodeSnapshots.get("unrelated"));
});

it("isolates canvas state and continues the mutation queue after a failure", async () => {
  const first = createStudioStore();
  const second = createStudioStore();
  first.getState().setStudioReady(true);
  expect(second.getState().studioReady).toBe(false);

  const calls: string[] = [];
  await expect(
    first.getState().enqueue(async () => {
      calls.push("failed");
      throw new Error("rejected");
    }),
  ).rejects.toThrow("rejected");
  await first.getState().enqueue(async () => {
    calls.push("continued");
  });
  expect(calls).toEqual(["failed", "continued"]);
});
