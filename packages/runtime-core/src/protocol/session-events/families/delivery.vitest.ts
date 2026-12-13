import { expect, test } from "vitest";

import { deliverySchemas } from "./delivery.js";

test("agent steering preserves its sender provenance through schema parsing", () => {
  const source = {
    onBehalfOf: { type: "user" as const, id: "requester" },
    agentMessage: {
      callId: "call",
      sender: "parent" as const,
      taskId: "task",
      taskName: "worker",
    },
    turnInput: "follow-up" as const,
    targetTurnId: "turn",
  };

  const parsed = deliverySchemas["delivery.admitted"].parse({
    type: "delivery.admitted",
    data: { deliveryId: "delivery", source },
  });

  expect(parsed).toMatchObject({ data: { source } });
});
