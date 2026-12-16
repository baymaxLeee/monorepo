import { matchRoutes, RouterContextProvider } from "react-router-dom";
import { expect, test } from "vitest";

import { routes } from ".";
test("different Canvas studios require a fresh document to discard SDK field memory", async () => {
  function open(path: string) {
    const url = new URL(path, "https://example.test/platform/canvas/");
    const match = matchRoutes(routes, url.pathname, "/platform/canvas")?.at(-1);
    if (!match || typeof match.route.loader !== "function") throw new Error("Canvas Studio route loader missing");
    return match.route.loader({
      request: new Request(url),
      url,
      pattern: match.route.path!,
      params: match.params,
      context: new RouterContextProvider(),
    });
  }
  expect(await open("projects/one/studio/a")).toBeNull();
  expect(await open("projects/one/studio/a?panel=chat")).toBeNull();
  for (const target of ["projects/one/studio/b", "projects/two/canvases/a"]) {
    const response = await open(target);
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).headers.get("Location")).toBe(`https://example.test/platform/canvas/${target}`);
    expect((response as Response).headers.has("X-Remix-Reload-Document")).toBe(true);
  }
});
