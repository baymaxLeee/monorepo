import assert from "node:assert/strict";
import test from "node:test";

import { TurnPreparationRejectedError } from "@repo/runtime-core";

import { renewTurnCapabilities, resolveStepProvider } from "./step-provider.js";

const capability = {
  provider: {
    id: "provider",
    model: "model",
    baseUrl: "https://provider.example/v1",
    accessToken: "renewed-secret",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsImageInput: true,
    providerKind: "chat",
  },
  toolGrant: "test-grant",
  plugins: {
    schemaVersion: 1,
    snapshotId: "snapshot",
    snapshotDigest: `sha256:${"0".repeat(64)}`,
    plugins: [],
    connectionGrants: [],
  },
  skills: [],
  memory: { personal: null, topics: ["Release checks"] },
};

test("the same provider ID cannot bind a stale model to new settings", async (t) => {
  const selected = { providerId: capability.provider.id, model: "replacement" };
  const fetcher = t.mock.method(globalThis, "fetch", async () => Response.json(capability.provider));
  await assert.rejects(resolveStepProvider("session", selected, capability.provider), /different model provider/);
  assert.equal(fetcher.mock.callCount(), 1);
});

test("recovery renews complete capabilities with workload identity and no submitted credential", async () => {
  let request: Request | undefined;
  const result = await renewTurnCapabilities("session", "provider", undefined, async (input, init) => {
    request = new Request(input, init);
    return Response.json(capability);
  });
  assert.equal(result.provider.accessToken, "renewed-secret");
  assert.equal(request?.headers.get("X-Caller-Service"), "runtime");
  const body = await request?.json();
  assert.deepEqual(body, {
    provider_id: "provider",
  });
  assert.equal(JSON.stringify(body).includes("accessToken"), false);
  assert.equal(JSON.stringify(body).includes("renewed-secret"), false);
});

test("recovery capability renewal fails closed on ownership denial and provider mismatch", async () => {
  await assert.rejects(
    renewTurnCapabilities("session", "provider", undefined, async () => new Response(null, { status: 404 })),
    /authorization failed.*404/,
  );
  await assert.rejects(
    renewTurnCapabilities("session", "provider", undefined, async () =>
      Response.json({ ...capability, provider: { ...capability.provider, id: "other" } }),
    ),
    /different model provider/,
  );
});

test("invalid capability data refuses preparation without including response contents", async () => {
  await assert.rejects(
    renewTurnCapabilities("session", "provider", undefined, async () =>
      Response.json({ ...capability, provider: { accessToken: "private-value" } }),
    ),
    (error) => error instanceof TurnPreparationRejectedError && !error.reason.includes("private-value"),
  );
});

test("canvas renews through its product with the original actor", async () => {
  const id = "cv" + "a".repeat(30);
  const renewed = await renewTurnCapabilities(
    id,
    "provider",
    undefined,
    async (input, init) => {
      const request = new Request(input, init);
      assert.equal(new URL(request.url).port, "8012");
      assert.equal(request.headers.get("X-Authenticated-User-ID"), "collaborator");
      assert.deepEqual(await request.json(), { provider_id: "provider" });
      return Response.json(capability);
    },
    "collaborator",
  );
  assert.equal(renewed.provider.id, "provider");
});
