import assert from "node:assert/strict";
import test from "node:test";

import type { MediaCapabilities } from "../../../infrastructure/provider/capability.js";
import { selectMediaProvider } from "./media-task.js";

function provider(model: string, isDefault: boolean) {
  return {
    id: model,
    model,
    baseUrl: "https://ark.example/api/v3",
    accessToken: "secret",
    contextWindow: 0,
    maxOutputTokens: 0,
    pricing: null,
    providerKind: "image" as const,
    isDefault,
  };
}

test("image generation prefers the current Seedream capability over a retiring legacy default", () => {
  const media: MediaCapabilities = {
    providers: [provider("doubao-seedream-5-0-260128", true), provider("doubao-seedream-5-5-261028", false)],
  };

  assert.equal(selectMediaProvider(media, "image").model, "doubao-seedream-5-5-261028");
});
