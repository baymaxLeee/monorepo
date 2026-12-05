import { describe, expect, it } from "vitest";

import type { LocalSessionSnapshot } from "../contracts/bridge.generated";
import type { LocalJournal } from "../electron/runtime/journal";
import { desktopRecoverySnapshot, restoreDesktopRecoverySnapshot } from "../electron/runtime/recovery-snapshot";

function session(): LocalSessionSnapshot {
  return {
    pluginActivations: [{ origin: "local", pluginId: "plugin", bindings: { project: "one" } }],
    clientCapabilities: { uiAgent: "ui-sdk" },
  } as unknown as LocalSessionSnapshot;
}

const settings = {
  revision: 1,
  providerId: "provider",
  model: "model",
  reasoningEffort: "medium",
  authorizationMode: "ask-for-approval",
} as ReturnType<LocalJournal["settings"]>;

describe("Desktop provisional recovery snapshot", () => {
  it("restores the admitted plugin and client capabilities before Host preparation", () => {
    const admitted = session();
    const snapshot = desktopRecoverySnapshot(admitted, settings, "delivery");
    const stale = { ...admitted, pluginActivations: [], clientCapabilities: {} };

    restoreDesktopRecoverySnapshot(stale, snapshot);

    expect(stale.pluginActivations).toEqual(admitted.pluginActivations);
    expect(stale.clientCapabilities).toEqual({ uiAgent: "ui-sdk" });
  });

  it("fails closed when the persisted capability binding is inconsistent", () => {
    const admitted = session();
    const snapshot = desktopRecoverySnapshot(admitted, settings, "delivery");
    expect(() =>
      restoreDesktopRecoverySnapshot(admitted, {
        ...snapshot,
        execution: { ...snapshot.execution, contextSourceDigest: "changed" },
      }),
    ).toThrow("capability binding changed");
  });
});
