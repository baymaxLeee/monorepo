import { usePlatformStore, type PlatformUser } from "@repo/shared/platform";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

import { authorizeClient } from "../auth/session";
import { Component, nativeRequest } from "./native-login";

vi.mock("../auth/session", () => ({ authorizeClient: vi.fn() }));
const challenge = "a".repeat(43),
  state = "b".repeat(43);
const redirect = "http://127.0.0.1:60123/auth/callback";
const query = new URLSearchParams({
  client_id: "baymax",
  code_challenge: challenge,
  code_challenge_method: "S256",
  response_type: "code",
  redirect_uri: redirect,
  state,
}).toString();
afterEach(() => {
  cleanup();
  usePlatformStore.getState().setUser(null);
});

it("only returns the code to the fixed loopback callback", () => {
  for (const invalid of [
    query + "&redirect_uri=https://example.test",
    query.replace("baymax", "other"),
    query.replace("S256", "plain"),
    query.replace("127.0.0.1", "example.test"),
    query.replace("auth%2Fcallback", "redirect"),
  ])
    expect(nativeRequest(new URLSearchParams(invalid))).toBeUndefined();
  const request = nativeRequest(new URLSearchParams(query));
  expect(request?.callback("abc")).toBe("http://127.0.0.1:60123/auth/callback?state=" + state + "&code=abc");
  expect(request?.callback()).toContain("error=access_denied");
  for (const port of ["80", "65536", "8080@example.test", "8080/path"]) {
    expect(nativeRequest(new URLSearchParams(query.replace("60123", port)))).toBeUndefined();
  }
});
it("requires consent for the displayed identity and team before requesting a grant", async () => {
  usePlatformStore.getState().setUser({
    id: "u",
    account: "alice",
    activeWorkspace: { workspaceId: "w", workspaceName: "Team" },
  } as PlatformUser);
  vi.mocked(authorizeClient).mockRejectedValueOnce(new Error("expired"));
  render(
    <MemoryRouter initialEntries={["/oauth/authorize?" + query]}>
      <Component />
    </MemoryRouter>,
  );
  expect(screen.getByText(/alice · Team/)).toBeTruthy();
  expect(authorizeClient).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "允许登录" }));
  expect(authorizeClient).toHaveBeenCalledWith("u", "w", challenge, redirect);
  expect(await screen.findByRole("button", { name: "允许登录" })).toBeTruthy();
});
