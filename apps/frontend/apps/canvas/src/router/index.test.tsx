import { matchRoutes } from "react-router-dom";
import { expect, test } from "vitest";

import { routes } from ".";

test.each(["studio", "canvases"])("Studio navigation keeps %s in the current document", (segment) => {
  const match = matchRoutes(routes, `/projects/one/${segment}/two`)?.at(-1);
  expect(match?.params).toEqual({ projectId: "one", canvasId: "two" });
  expect(match?.route.lazy).toBeTypeOf("function");
  expect(match?.route.loader).toBeUndefined();
});
