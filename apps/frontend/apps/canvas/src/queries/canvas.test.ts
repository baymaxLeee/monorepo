import type * as CanvasApi from "@repo/api/canvas";
import { CanvasResourceType } from "@repo/api/canvas";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";

import { canvasQueries, canvasQueryKeys } from "./canvas";

const api = vi.hoisted(() => ({
  createConversation: vi.fn(async () => ({ id: "conversation" })),
  getProject: vi.fn(async () => ({ project: { name: "Project" } })),
  listProjects: vi.fn(async () => ({
    items: [
      {
        project_id: "project",
        name: "Project",
        created_by: "user",
        created_at: "2026-12-02T00:00:00Z",
        updated_at: "2026-12-02T00:00:00Z",
        stats: { canvas_count: 0, resource_count: 0, selected_video_duration_millis: 0 },
      },
    ],
    page: { total: 1, page_num: 1, page_size: 20, total_page: 1 },
  })),
}));

vi.mock("@repo/api/canvas", async (importOriginal) => ({
  ...(await importOriginal<typeof CanvasApi>()),
  canvasGetProject: api.getProject,
  canvasListProjects: api.listProjects,
}));
vi.mock("@repo/api/chat", () => ({ createCanvasConversation: api.createConversation }));

const clients: QueryClient[] = [];

function createClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  vi.clearAllMocks();
});

test("project observers share one request and forward cancellation", async () => {
  const client = createClient();

  const [first, second] = await Promise.all([
    client.query(canvasQueries.project("project")),
    client.query(canvasQueries.project("project")),
  ]);

  expect(second).toBe(first);
  expect(api.getProject).toHaveBeenCalledOnce();
  expect(api.getProject).toHaveBeenCalledWith("project", {
    signal: expect.any(AbortSignal),
    skipErrorNotify: true,
  });
  expect(client.getQueryData(canvasQueryKeys.project("project"))).toBe(first);
});

test("canvas conversations are isolated by project and canvas while duplicate observers are idempotent", async () => {
  const client = createClient();

  await Promise.all([
    client.query(canvasQueries.conversation("project", "canvas-a", "request-a")),
    client.query(canvasQueries.conversation("project", "canvas-a", "request-b")),
    client.query(canvasQueries.conversation("project", "canvas-b", "request-c")),
  ]);

  expect(api.createConversation).toHaveBeenCalledTimes(2);
  expect(api.createConversation).toHaveBeenCalledWith(
    { request_id: "request-a", project_id: "project", canvas_id: "canvas-a" },
    { signal: expect.any(AbortSignal), skipErrorNotify: true },
  );
  expect(client.getQueryData(canvasQueryKeys.conversation("project", "canvas-a"))).toEqual({ id: "conversation" });
  expect(client.getQueryData(canvasQueryKeys.conversation("project", "canvas-b"))).toEqual({ id: "conversation" });
});

test("infinite project observers share the canonical parameterized cache", async () => {
  const client = createClient();
  const options = canvasQueries.projects({ keyword: "project", ascending: false, sortKey: "updatedAt" });

  const [first, second] = await Promise.all([client.fetchInfiniteQuery(options), client.fetchInfiniteQuery(options)]);

  expect(second).toBe(first);
  expect(api.listProjects).toHaveBeenCalledOnce();
  expect(api.listProjects).toHaveBeenCalledWith(
    { keyword: "project", sort_direction: "DESC", page_num: 1, page_size: 20 },
    { signal: expect.any(AbortSignal), skipErrorNotify: true },
  );
  expect(first.pages[0]?.Items[0]?.ProjectID).toBe("project");
});

test("resource cache keys include every list parameter and normalize batch identity", () => {
  expect(
    canvasQueryKeys.resourceList("project", {
      keyword: "cat",
      pageNum: 1,
      pageSize: 20,
      type: CanvasResourceType.CHARACTER,
    }),
  ).not.toEqual(
    canvasQueryKeys.resourceList("project", {
      keyword: "cat",
      pageNum: 2,
      pageSize: 20,
      type: CanvasResourceType.CHARACTER,
    }),
  );
  expect(canvasQueryKeys.resourceGenerationStates("project", "resource", ["b", "a"])).toEqual(
    canvasQueryKeys.resourceGenerationStates("project", "resource", ["a", "b"]),
  );
});
