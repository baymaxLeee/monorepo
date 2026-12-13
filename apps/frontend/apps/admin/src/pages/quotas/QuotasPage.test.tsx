import { usePlatformStore } from "@repo/shared/platform";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

import { QuotasPage } from "./QuotasPage";

const mocks = vi.hoisted(() => ({
  getQuota: vi.fn(),
  listUsers: vi.fn(),
  setQuota: vi.fn(),
}));

vi.mock("@repo/api/iam", () => ({ listPlatformUsers: mocks.listUsers }));
vi.mock("@repo/api/ai-gateway", () => ({
  getUserTokenQuota: mocks.getQuota,
  setUserTokenQuota: mocks.setQuota,
}));

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <QuotasPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  usePlatformStore.getState().setUser({
    id: "admin",
    account: "root",
    email: "root@example.com",
    displayName: "Root",
    avatarUrl: "",
    locale: "zh-CN",
    timezone: "Asia/Shanghai",
    theme: "system",
    marketingOptIn: false,
    emailVerified: true,
    roles: ["super_admin"],
    activeWorkspace: null,
    memberships: [],
  });
  mocks.listUsers.mockResolvedValue([
    {
      id: "user-1",
      account: "alice",
      email: "alice@example.com",
      displayName: "Alice",
      createdAt: "2026-12-01T00:00:00Z",
    },
  ]);
  mocks.getQuota.mockResolvedValue({
    limitTokens: 1_000_000,
    usedTokens: 250_000,
    reservedTokens: 10_000,
    remainingTokens: 740_000,
    periodStart: "2026-12-01T00:00:00Z",
    periodEnd: "2027-01-01T00:00:00Z",
  });
  mocks.setQuota.mockResolvedValue({
    limitTokens: 2_000_000,
    usedTokens: 250_000,
    reservedTokens: 10_000,
    remainingTokens: 1_740_000,
    periodStart: "2026-12-01T00:00:00Z",
    periodEnd: "2027-01-01T00:00:00Z",
  });
});

test("super admin selects a platform user and updates the monthly token limit", async () => {
  renderPage();
  expect(await screen.findByText("alice")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看 / 配置" }));
  expect(await screen.findByText("740,000 tokens")).toBeTruthy();
  const input = screen.getByRole("spinbutton", { name: "月度 token 上限" });
  fireEvent.change(input, { target: { value: "2000000" } });
  fireEvent.click(screen.getByRole("button", { name: "保存额度" }));
  await waitFor(() =>
    expect(mocks.setQuota).toHaveBeenCalledWith("user-1", { limitTokens: 2_000_000 }, { skipErrorNotify: true }),
  );
});

test("non-super-admin cannot load the platform user directory", () => {
  usePlatformStore.setState((state) => ({ user: state.user && { ...state.user, roles: [] } }));
  renderPage();
  expect(screen.getByText("只有平台 super_admin 可以查看和修改用户额度。")).toBeTruthy();
  expect(mocks.listUsers).not.toHaveBeenCalled();
});
