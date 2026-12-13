import { usePlatformStore } from "@repo/shared/platform";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";

import { PlatformQuotaMenu } from "./PlatformQuotaMenu";

const mocks = vi.hoisted(() => ({ getQuota: vi.fn() }));
vi.mock("@repo/api/ai-gateway", () => ({ getUserTokenQuota: mocks.getQuota }));

beforeEach(() => {
  vi.clearAllMocks();
  usePlatformStore.getState().setUser({
    id: "user-1",
    account: "alice",
    email: "alice@example.com",
    displayName: "Alice",
    avatarUrl: "",
    locale: "zh-CN",
    timezone: "Asia/Shanghai",
    theme: "system",
    marketingOptIn: false,
    emailVerified: true,
    roles: [],
    activeWorkspace: null,
    memberships: [],
  });
  mocks.getQuota.mockResolvedValue({
    limitTokens: 1_000_000,
    usedTokens: 250_000,
    reservedTokens: 10_000,
    remainingTokens: 740_000,
    periodStart: "2026-12-01T00:00:00Z",
    periodEnd: "2027-01-01T00:00:00Z",
  });
});

test("opens the current user's shared quota card to the right of the platform rail", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PlatformQuotaMenu />
    </QueryClientProvider>,
  );
  const trigger = screen.getByRole("button", { name: "AI 用量" });
  expect(mocks.getQuota).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  expect(await screen.findByText("平台内所有产品共享的个人月度额度")).toBeTruthy();
  expect(await screen.findByText("740,000")).toBeTruthy();
  expect(screen.getByRole("progressbar", { name: "本月 AI token 剩余 74%" })).toBeTruthy();
  await waitFor(() => expect(mocks.getQuota).toHaveBeenCalledWith("user-1", expect.any(Object)));
});
