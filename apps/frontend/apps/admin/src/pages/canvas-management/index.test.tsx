import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { Component } from "./index";

const api = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn(), members: vi.fn(), save: vi.fn() }));
vi.mock("@repo/api/canvas", () => ({
  canvasAdminListProjects: api.list,
  canvasAdminGetProject: api.detail,
  canvasAdminUpdateProject: api.save,
}));
vi.mock("@repo/api/iam", () => ({ listWorkspaceMembers: api.members }));
vi.mock("../../identity", () => ({
  useAdminIdentity: () => ({ userId: "u", activeWorkspaceId: "w", isWorkspaceAdmin: true }),
}));

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30000 } } });
  return render(
    <QueryClientProvider client={client}>
      <Component />
    </QueryClientProvider>,
  );
}
test("project pagination stops with the route", async () => {
  api.list.mockReturnValueOnce(new Promise(() => {}));
  const page = mount();
  await waitFor(() => expect(api.list).toHaveBeenCalled());
  const signal = api.list.mock.calls[0][1]?.signal;
  page.unmount();
  expect(signal?.aborted).toBe(true);
});
test("editing shares the selected detail and roster, then refreshes the saved projection", async () => {
  const project = { project_id: "p", name: "项目", member_user_ids: ["u"], created_by: "u", used_amount: 4 };
  api.list.mockResolvedValue({ items: [project], page: { total: 1 } });
  api.members.mockResolvedValue([]);
  api.detail.mockResolvedValue({ project });
  api.save.mockResolvedValue({ project: { ...project, used_amount: 8 } });
  const page = mount();
  await screen.findByText(/当前已用金额：4/);
  fireEvent.click(screen.getByRole("button", { name: "编辑项目" }));
  await screen.findByRole("dialog");
  expect(api.detail).toHaveBeenCalledOnce();
  expect(api.members).toHaveBeenCalledOnce();
  api.detail.mockResolvedValue({ project: { ...project, used_amount: 8 } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await screen.findByText(/当前已用金额：8/);
  expect(api.save).toHaveBeenCalledOnce();
  page.unmount();
});
