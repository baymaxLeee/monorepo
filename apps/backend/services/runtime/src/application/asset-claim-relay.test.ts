import assert from "node:assert/strict";
import test from "node:test";

import { drainAssetClaimIntents, type ClaimDelivery, type ClaimIntent } from "./asset-claim-relay.js";

const intent: ClaimIntent = {
  owner_type: "session-file",
  owner_id: "file",
  slot: "source",
  generation: 1,
  asset_id: "asset",
  revision_id: "revision",
  kind: "strong",
  desired_state: "active",
  attempt_count: 0,
  state_version: "2",
};

for (const desired of ["active", "released"] as const) {
  test("cancellation finishes one in-flight " + desired + " claim without taking another", async () => {
    const events: string[] = [];
    const abort = new AbortController();
    const deps: ClaimDelivery = {
      async claimNext() {
        events.push("claim");
        return { ...intent, desired_state: desired };
      },
      async prepareClaim() {
        events.push("prepare");
        abort.abort();
      },
      async activateClaim() {
        events.push("active");
      },
      async releaseClaim() {
        events.push("released");
      },
      async markDelivered(row) {
        events.push("commit:" + row.state_version);
      },
      async markFailed() {
        assert.fail();
      },
      reportError() {
        assert.fail();
      },
    };
    await drainAssetClaimIntents(deps, abort.signal);
    assert.deepEqual(events, ["claim", "prepare", desired, "commit:2"]);
  });
}

test("a failed delivery records one retry against the claimed version", async () => {
  let available = true;
  const events: string[] = [];
  await drainAssetClaimIntents(
    {
      async claimNext() {
        if (!available) return;
        available = false;
        return intent;
      },
      async prepareClaim() {
        throw new Error("offline");
      },
      async activateClaim() {
        assert.fail();
      },
      async releaseClaim() {
        assert.fail();
      },
      async markDelivered() {
        assert.fail();
      },
      async markFailed(row, count, _next, message) {
        events.push([row.state_version, count, message].join("/"));
      },
      reportError() {
        events.push("reported");
      },
    },
    new AbortController().signal,
  );
  assert.deepEqual(events, ["2/1/offline", "reported"]);
});
