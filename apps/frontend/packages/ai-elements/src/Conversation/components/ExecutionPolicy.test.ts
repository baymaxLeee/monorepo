import { describe, expect, it } from "vitest";

import type { AuthorizationMode } from "./ExecutionPolicy";

describe("ExecutionPolicy contract", () => {
  it.each(["ask-for-approval", "risk-based-approval", "full-access"] as const)(
    "accepts the product authorization mode %s directly",
    (mode) => {
      expect(mode satisfies AuthorizationMode).toBe(mode);
    },
  );
});
