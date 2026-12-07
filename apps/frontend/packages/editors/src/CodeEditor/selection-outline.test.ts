import { expect, test } from "vitest";

import { selectionOutlines } from "./selection-outline";

test("keeps the common edge straight and rounds the outer and inset corners of a step", () => {
  const paths = selectionOutlines([
    { left: 0, right: 10, top: 0, bottom: 20 },
    { left: 0, right: 30, top: 20, bottom: 40 },
    { left: 0, right: 30, top: 40, bottom: 60 },
  ]);
  expect(paths).toHaveLength(1);
  const corners = Array.from(paths[0].matchAll(/Q([^ ]+)/g), (match) => match[1]);
  expect(corners.sort()).toEqual(["0,0", "0,60", "10,0", "10,20", "30,20", "30,60"].sort());
});

test("keeps disjoint ranges separate and merges adjacent fragments on one visual row", () => {
  const paths = selectionOutlines([
    { left: 2, right: 10, top: 0, bottom: 20 },
    { left: 10, right: 20, top: 0, bottom: 20 },
    { left: 21, right: 30, top: 20, bottom: 40 },
  ]);
  expect(paths).toHaveLength(2);
  expect(paths[0].match(/Q/g)).toHaveLength(4);
});
