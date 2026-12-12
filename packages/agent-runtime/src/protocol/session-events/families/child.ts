import { z } from "zod";

import { conforming, envelopeOf, id } from "../common.js";
import type { Envelope } from "../envelope.js";

/** The payload of `child.opened`: a call or task opened a child session, such as a subagent's. */
export interface ChildOpenedData {
  /** The child session; its own lifecycle lives in its own stream. */
  readonly sessionId: string;
  readonly owner: { readonly callId: string } | { readonly taskId: string };
  readonly name: string;
}

/**
 * The parent accepted a delivery for dispatch to the child. The child journal
 * records admission, consumption and settlement under the same delivery ID.
 */
export interface ChildSentData {
  /** The child session addressed by the delivery. */
  readonly sessionId: string;
  /** The delivery's id in the child's stream, not one of this session's deliveries. */
  readonly childDeliveryId: string;
  /** The call the delivery was sent for. */
  readonly callId: string;
}

/** The fact that introduces a child session. */
export type ChildOpened = Envelope<"child.opened", ChildOpenedData>;
/** The fact authorizing dispatch of one delivery to the child session. */
export type ChildSent = Envelope<"child.sent", ChildSentData>;
/** Any fact in the `child` family. */
export type ChildFact = ChildOpened | ChildSent;

export const childSchemas = {
  "child.opened": envelopeOf(
    "child.opened",
    conforming<ChildOpenedData>()(
      z.strictObject({
        name: z.string(),
        owner: z.union([z.strictObject({ callId: id }), z.strictObject({ taskId: id })]),
        sessionId: id,
      }),
    ),
  ),
  "child.sent": envelopeOf(
    "child.sent",
    conforming<ChildSentData>()(z.strictObject({ callId: id, childDeliveryId: id, sessionId: id })),
  ),
};
