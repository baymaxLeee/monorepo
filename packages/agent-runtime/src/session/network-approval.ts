import { randomUUID } from "node:crypto";

import type { ExecutionPermit } from "../execution/authorization/permit.js";
import type { RuntimeTurnAttemptOwnership } from "../execution/journal.js";
import { canonicalNetworkEndpoint, type NetworkEndpointAuthority } from "../execution/policy/permissions.js";
import { canonicalDigest } from "../protocol/canonical.js";
import type { StoredRuntimeSession } from "./journal-session.js";
import { fact, transition } from "./machine/commit.js";
import { APPROVAL_SESSION_OPTION_ID, canonicalApprovalRequest } from "./machine/responses.js";

/** The socket waits on the existing Turn. Its Response never claims another attempt. */
export async function reviewNetworkConnection(
  session: StoredRuntimeSession,
  owner: RuntimeTurnAttemptOwnership,
  permit: ExecutionPermit,
  endpoint: NetworkEndpointAuthority,
  signal: AbortSignal,
) {
  const target = canonicalNetworkEndpoint(endpoint);
  if (
    permit.sessionId !== session.sessionId ||
    permit.turnId !== owner.turnId ||
    target.environmentId !== permit.environment.id
  )
    return false;
  const interactionId = "network_" + randomUUID();
  const writer = session.forTurnAttempt(owner.turnId, owner.attemptEpoch);
  const result = await writer.transition({ at: new Date().toISOString(), commitId: interactionId }, (view) => {
    signal.throwIfAborted();
    const attempt = view.attempts[permit.attemptId];
    if (
      attempt?.status !== "running" ||
      attempt.callId !== permit.callId ||
      attempt.turnAttemptEpoch !== owner.attemptEpoch
    )
      throw new Error("The network request no longer belongs to a running Bash attempt");
    const approved = Object.values(view.interactions).find((row) => {
      if (
        row.request.kind !== "network-approval" ||
        row.origin ||
        row.outcome !== "accepted" ||
        row.response?.optionId !== APPROVAL_SESSION_OPTION_ID ||
        !row.request.networkTarget
      )
        return false;
      const { attemptId, ...previous } = row.request.networkTarget;
      return (
        view.attempts[attemptId]?.policyRevision === permit.policyRevision &&
        canonicalDigest(previous) === canonicalDigest(target)
      );
    });
    if (approved) return { replayOf: approved.interactionId };
    return transition([
      fact("interaction.opened", {
        interactionId,
        subject: { callId: permit.callId },
        subjectRevision: 1,
        request: {
          ...canonicalApprovalRequest(`允许这条命令连接 ${target.protocol}://${target.host}:${target.port} 吗？`),
          kind: "network-approval",
          networkTarget: { ...target, attemptId: permit.attemptId },
        },
      }),
    ]);
  });
  if (result.type === "replayed") return !signal.aborted;
  const stop = new AbortController();
  const wait = AbortSignal.any([signal, stop.signal]);
  try {
    const settled = session.observeJournal(result.projection.position, wait, (line) => {
      if (
        line.facts.some((event) => event.type === "interaction.settled" && event.data.interactionId === interactionId)
      )
        stop.abort();
    });
    // An observer may have answered immediately as the open commit was published.
    try {
      if ((await writer.load()).view.interactions[interactionId]?.status === "settled") stop.abort();
    } catch (error) {
      stop.abort();
      await settled;
      throw error;
    }
    await settled;
    return !signal.aborted && (await writer.load()).view.interactions[interactionId]?.outcome === "accepted";
  } finally {
    stop.abort();
    if (signal.aborted)
      await writer.transition({ at: new Date().toISOString(), commitId: interactionId + ":closed" }, (view) =>
        view.interactions[interactionId]?.status === "open"
          ? transition([
              fact("interaction.settled", { interactionId, outcome: "withdrawn", reason: "network-request-closed" }),
            ])
          : { replayOf: interactionId },
      );
  }
}
