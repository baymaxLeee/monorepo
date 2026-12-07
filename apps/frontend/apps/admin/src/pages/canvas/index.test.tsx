import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { Component } from "./index";

const { save } = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("@repo/api/admin", () => ({
  getCanvasSettings: async () => ({
    revision: 3,
    defaults: { inference: { provider_id: "provider-id", parameters: {} }, image: null, video: null },
  }),
  updateCanvasSettings: async (input: unknown) => {
    save(input);
    return { revision: 4, defaults: { inference: null, image: null, video: null } };
  },
}));
vi.mock("@repo/api/ai-gateway", () => ({
  listProviders: async () => [{ id: "provider-id", model: "Example Chat", provider_kind: "chat", is_enabled: true }],
}));
vi.mock("../../identity", () => ({ useAdminIdentity: () => ({ isWorkspaceAdmin: true, activeWorkspaceId: "test" }) }));
vi.mock("./BenefitPackages", () => ({ BenefitPackages: () => null }));

test("shows model names and unset labels before opening and saves provider IDs", async () => {
  render(<Component />);
  const fields = await screen.findAllByRole("combobox", { name: "默认模型" });
  expect(fields.map((field) => field.querySelector("[data-slot=select-value]")?.textContent)).toEqual([
    "Example Chat",
    "未设置",
    "未设置",
  ]);
  const trigger = screen.getAllByRole("combobox", { name: "默认模型" })[0]!;
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(await screen.findByRole("option", { name: "Example Chat", selected: true })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: /保存/ }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({
      expected_revision: 3,
      defaults: { inference: { provider_id: "provider-id", parameters: {} }, image: null, video: null },
    }),
  );
});
