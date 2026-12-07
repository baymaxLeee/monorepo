import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";

import { ProvidersPage } from "./ProvidersPage";

const state = vi.hoisted(() => ({
  isSuperAdmin: false,
  listProviders: vi.fn(),
}));

vi.mock("../../identity", () => ({ useAdminIdentity: () => ({ isSuperAdmin: state.isSuperAdmin }) }));
vi.mock("@repo/api/ai-gateway", () => ({
  listProviders: state.listProviders,
  createProvider: vi.fn(),
  updateProvider: vi.fn(),
  deleteProvider: vi.fn(),
  setDefaultProvider: vi.fn(),
  testProvider: vi.fn(),
}));

beforeEach(() => {
  state.isSuperAdmin = false;
  state.listProviders.mockReset().mockResolvedValue([
    {
      id: "provider-1",
      user_id: "operator",
      workspace_id: "workspace",
      tenant_id: "tenant",
      model: "model-1",
      provider_kind: "chat",
      responses_dialect: "ark_responses",
      base_url: "https://example.com/v1",
      api_key_masked: "sk-***alue",
      pricing: null,
      context_window_k: 128,
      max_output_tokens_k: 8,
      supports_image_input: false,
      is_default: false,
      is_enabled: true,
      created_at: "2026-12-07T00:00:00Z",
      updated_at: "2026-12-07T00:00:00Z",
    },
  ]);
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ProvidersPage />
    </QueryClientProvider>,
  );
}

test("authenticated users can inspect providers without management controls", async () => {
  renderPage();
  expect(await screen.findByText("model-1")).toBeTruthy();
  expect(screen.getByText("只读目录")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "新增模型" })).toBeNull();
  expect(screen.queryByRole("button", { name: "测试" })).toBeNull();
  expect(screen.queryByRole("button", { name: "设默认" })).toBeNull();
  expect(screen.queryByRole("button", { name: "编辑" })).toBeNull();
  expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
});

test("super admins receive provider management controls", async () => {
  state.isSuperAdmin = true;
  renderPage();
  expect(await screen.findByText("model-1")).toBeTruthy();
  expect(screen.getByRole("button", { name: "新增模型" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "测试" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "设默认" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "编辑" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "删除" })).toBeTruthy();
});
