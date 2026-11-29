import { render } from "@testing-library/react";
import { expect, test } from "vitest";

import { TraceLine } from "../shadcn/trace";

test("a running trace marks its title without assigning an icon color", () => {
  const { container } = render(<TraceLine status="running">Reading</TraceLine>);
  const line = container.querySelector('[data-slot="trace-line"]')!;

  expect(line.getAttribute("data-status")).toBe("running");
  expect(line.className).toContain("data-[status=running]:*:data-[slot=trace-title]:shimmer");
  expect(line.className).not.toContain("data-[slot=trace-icon]:text-");
});
