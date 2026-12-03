// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { callRequested, callSettled, callStarted } from "#harness/call-facts.js";
import type { Clearance } from "#harness/clearance.js";
import type { Commit } from "#harness/types.js";
import type { FactOf } from "#protocol/session-events/facts.js";

import { commitOf, fact } from "./commit.js";

type Requested = Parameters<typeof callRequested>[0];

export function requestCalls(calls: readonly Requested[]): Commit {
  return commitOf(calls.map(callRequested));
}

export function requestCall(call: Requested): Commit {
  return requestCalls([call]);
}

export function requestProviderCalls(calls: readonly Requested[]): Commit {
  return commitOf(
    calls.flatMap((call) => [callRequested(call), callStarted(call.callId, { clearedBy: { policy: "provider" } })]),
  );
}

export function startCall(clearance: Clearance, taskId?: string): Commit {
  return commitOf([
    callStarted(clearance.callId, {
      ...(clearance.clearedBy === undefined ? {} : { clearedBy: clearance.clearedBy }),
      ...(taskId === undefined ? {} : { taskId }),
    }),
  ]);
}

export function settleCall(input: Parameters<typeof callSettled>[0]): Commit {
  return commitOf([callSettled(input)]);
}

export function prepareAttempt(data: FactOf<"attempt.prepared">["data"]): Commit {
  return commitOf([fact("attempt.prepared", data)]);
}

export function startAttempt(attemptId: string): Commit {
  return commitOf([fact("attempt.started", { attemptId })]);
}

export function settleAttempt(data: FactOf<"attempt.settled">["data"]): Commit {
  return commitOf([fact("attempt.settled", data)]);
}
