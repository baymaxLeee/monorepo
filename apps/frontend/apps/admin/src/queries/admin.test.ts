import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";

import { adminQueries, adminQueryKeys } from "./admin";

const api = vi.hoisted(() => ({
  listApps: vi.fn(async () => [{ id: "admin" }]),
  listPlugins: vi.fn(async () => [{ pluginId: "builtin" }]),
  listProviders: vi.fn(async () => [{ id: "provider" }]),
  listSkills: vi.fn(async () => [{ id: "skill" }]),
}));

vi.mock("@repo/api/admin", () => ({
  listAgentPlugins: api.listPlugins,
  listApps: api.listApps,
  listSkills: api.listSkills,
}));
vi.mock("@repo/api/ai-gateway", () => ({ listProviders: api.listProviders }));

const clients: QueryClient[] = [];

function createClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

test("admin query options share one request and forward TanStack cancellation", async () => {
  const client = createClient();

  const [first, second] = await Promise.all([client.query(adminQueries.apps()), client.query(adminQueries.apps())]);

  expect(first).toEqual([{ id: "admin" }]);
  expect(second).toBe(first);
  expect(api.listApps).toHaveBeenCalledOnce();
  expect(api.listApps).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), skipErrorNotify: true });
  expect(client.getQueryData(adminQueryKeys.apps)).toBe(first);
});

test("each admin resource has an isolated canonical cache key", async () => {
  const client = createClient();

  await Promise.all([
    client.query(adminQueries.plugins()),
    client.query(adminQueries.providers()),
    client.query(adminQueries.skills()),
  ]);

  expect(api.listPlugins).toHaveBeenCalledOnce();
  expect(api.listProviders).toHaveBeenCalledOnce();
  expect(api.listSkills).toHaveBeenCalledOnce();
  expect(client.getQueryData(adminQueryKeys.plugins)).toEqual([{ pluginId: "builtin" }]);
  expect(client.getQueryData(adminQueryKeys.providers)).toEqual([{ id: "provider" }]);
  expect(client.getQueryData(adminQueryKeys.skills)).toEqual([{ id: "skill" }]);
});
