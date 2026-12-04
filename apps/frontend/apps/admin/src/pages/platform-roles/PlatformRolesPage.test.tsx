import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { PlatformRolesPage } from "./PlatformRolesPage";

type Role = { id: string; name: string };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };

const { roleRequests, assignUserRole } = vi.hoisted(() => ({
  roleRequests: [] as Array<{ userId: string; deferred: Deferred<Role[]> }>,
  assignUserRole: vi.fn(async () => undefined),
}));

vi.mock("@repo/api/iam", () => ({
  listPlatformRoles: async () => [{ id: "super", name: "super_admin" }],
  listUserPlatformRoles: (userId: string) => {
    let resolve!: (value: Role[]) => void;
    const promise = new Promise<Role[]>((done) => {
      resolve = done;
    });
    roleRequests.push({ userId, deferred: { promise, resolve } });
    return promise;
  },
  assignUserRole,
  removeUserRole: vi.fn(async () => undefined),
}));
vi.mock("../../identity", () => ({ useAdminIdentity: () => ({ isSuperAdmin: true }) }));

test("keeps a role mutation bound to its original user when a new query wins", async () => {
  render(<PlatformRolesPage />);
  const input = screen.getByRole("textbox", { name: "用户 ID" });

  fireEvent.change(input, { target: { value: "user-a" } });
  fireEvent.click(screen.getByRole("button", { name: "查询" }));
  await waitFor(() => expect(roleRequests).toHaveLength(1));
  roleRequests[0]!.deferred.resolve([]);
  expect(await screen.findByRole("button", { name: "授予 super_admin" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "授予 super_admin" }));
  await waitFor(() => expect(assignUserRole).toHaveBeenCalledWith("user-a", { roleId: "super" }));
  await waitFor(() => expect(roleRequests).toHaveLength(2));

  fireEvent.change(input, { target: { value: "user-b" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(roleRequests).toHaveLength(3));
  roleRequests[2]!.deferred.resolve([{ id: "super", name: "super_admin" }]);
  expect(await screen.findByRole("button", { name: "撤销 super_admin" })).toBeTruthy();

  roleRequests[1]!.deferred.resolve([]);
  await waitFor(() => expect(screen.getByRole("button", { name: "撤销 super_admin" })).toBeTruthy());
});
