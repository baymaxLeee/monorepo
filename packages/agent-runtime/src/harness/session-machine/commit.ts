// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import type { ModelMessage } from "ai";

import { defined } from "#harness/facts.js";
import type { Commit, PublishSession } from "#harness/types.js";
import { canonicalDigest } from "#protocol/canonical.js";
import type { CommitLine, Fact, FactOf } from "#protocol/session-events/index.js";

import type { RuntimeSessionCommit } from "../../execution/journal.js";

declare const transitionBrand: unique symbol;

export interface Transition {
  readonly [transitionBrand]: true;
  readonly events: Commit;
  readonly messages?: readonly ModelMessage[];
}

export function fact<TType extends Fact["type"]>(
  type: TType,
  data: FactOf<TType>["data"],
  scope?: FactOf<TType>["scope"],
): FactOf<TType> {
  const envelope = { data: defined(data as object), type } as FactOf<TType>;
  return scope === undefined ? envelope : ({ ...envelope, scope } as FactOf<TType>);
}

export function commitOf(facts: readonly Fact[]): Commit {
  return Object.freeze([...facts]) as Commit;
}

export function transition(
  input: readonly Fact[] | { readonly events: readonly Fact[]; readonly messages?: readonly ModelMessage[] },
): Transition {
  const objectInput = input as {
    readonly events: readonly Fact[];
    readonly messages?: readonly ModelMessage[];
  };
  const events = Array.isArray(input) ? input : objectInput.events;
  const messages = Array.isArray(input) ? undefined : objectInput.messages;
  return Object.freeze({
    events: commitOf(events),
    ...(messages === undefined ? {} : { messages: Object.freeze([...messages]) }),
  }) as Transition;
}

export function unchangedBy(events: Commit): Transition {
  return transition(events);
}

export function commitTransitions(transitions: readonly Transition[]): Commit {
  return commitOf(transitions.flatMap((entry) => entry.events));
}

export function toCommitLine(change: Transition, at: string): CommitLine<Fact> {
  if (change.events.length === 0) throw new Error("a Runtime transition must commit at least one fact");
  return Object.freeze({ at, facts: change.events });
}

export function toRuntimeSessionCommit(
  change: Transition,
  input: { readonly at: string; readonly commitId: string },
): RuntimeSessionCommit {
  const line = toCommitLine(change, input.at);
  return Object.freeze({
    commitId: input.commitId,
    digest: canonicalDigest(line),
    line,
  });
}

export async function applyTransition(change: Transition, publish: PublishSession): Promise<void> {
  if (change.events.length > 0) await publish(change.events, change.messages);
}

export function committedMessages(change: Transition): readonly ModelMessage[] {
  return change.messages ?? [];
}
