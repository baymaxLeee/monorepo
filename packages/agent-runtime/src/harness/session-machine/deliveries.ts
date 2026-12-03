// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import type { Commit } from "#harness/types.js";
import type { Cause, ErrorInfo, Principal } from "#protocol/session-events/envelope.js";
import type { DeliveryAdmittedData } from "#protocol/session-events/families/delivery.js";
import type { SessionStartedData } from "#protocol/session-events/families/session.js";

import { commitOf, fact } from "./commit.js";

export interface AdmittedDelivery extends DeliveryAdmittedData {
  readonly recorded?: boolean;
  readonly ignored?: { readonly reason?: string };
}

export interface ControlDelivery {
  readonly deliveryId: string;
  readonly principal?: Principal;
}

export function admitDeliveries(
  deliveries: readonly AdmittedDelivery[],
  options: { readonly start?: SessionStartedData } = {},
): Commit {
  return commitOf([
    ...(options.start === undefined ? [] : [fact("session.started", options.start)]),
    ...deliveries.flatMap(({ ignored, recorded, ...admitted }) => [
      ...(recorded === true ? [] : [fact("delivery.admitted", admitted)]),
      ...(ignored === undefined
        ? []
        : [
            fact("delivery.settled", {
              deliveryId: admitted.deliveryId,
              outcome: "ignored",
              reason: ignored.reason,
            }),
          ]),
    ]),
  ]);
}

export function admitControl(
  delivery: ControlDelivery,
  control: string,
  options: { readonly applied?: true } = {},
): Commit {
  return commitOf([
    fact("delivery.admitted", {
      deliveryId: delivery.deliveryId,
      principal: delivery.principal,
      source: { control },
    }),
    ...(options.applied === true
      ? [fact("delivery.settled", { deliveryId: delivery.deliveryId, outcome: "applied" })]
      : []),
  ]);
}

export function settleDelivery(
  deliveryId: string,
  outcome: "handled" | "awaiting-input" | "applied" | "ignored" | "refused" | "failed",
  options: { readonly turnId?: string; readonly reason?: string } = {},
): Commit {
  return commitOf([
    fact("delivery.settled", {
      deliveryId,
      outcome,
      reason: options.reason,
      turnId: options.turnId,
    }),
  ]);
}

export function endSession(input: {
  readonly outcome: "completed" | "failed";
  readonly cause?: Cause;
  readonly error?: ErrorInfo;
}): Commit {
  return commitOf([fact("session.ended", input)]);
}
