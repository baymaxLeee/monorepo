import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { App } from "./App";

vi.mock("./router", async () => {
  const { createMemoryRouter } = await import("react-router-dom");
  const { ThemeToggle } = await import("./pages/layout/ThemeToggle");
  return { router: createMemoryRouter([{ path: "/", Component: ThemeToggle }]) };
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem("platform.theme");
  document.documentElement.classList.remove("light", "dark");
  document.documentElement.style.removeProperty("color-scheme");
});

test("switches from the resolved system theme and restores the explicit choice on remount", () => {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  vi.stubGlobal("matchMedia", () => ({ ...media, matches: true }));
  const { unmount } = render(<App />);
  const toggle = screen.getByRole("button", { name: "深色模式", pressed: true });
  expect(document.documentElement.classList.contains("dark")).toBe(true);

  fireEvent.click(toggle);
  expect(document.documentElement.classList.contains("dark")).toBe(false);
  expect(document.documentElement.style.colorScheme).toBe("light");
  expect(localStorage.getItem("platform.theme")).toBe("light");

  unmount();
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "深色模式", pressed: false }));
  expect(document.documentElement.classList.contains("dark")).toBe(true);
  expect(localStorage.getItem("platform.theme")).toBe("dark");
});

test("keeps the current page usable when browser storage is unavailable", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("Storage unavailable", "SecurityError");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Storage unavailable", "SecurityError");
  });
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "深色模式", pressed: false }));
  expect(document.documentElement.classList.contains("dark")).toBe(true);
});
