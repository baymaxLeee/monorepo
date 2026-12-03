// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import type { CommitLine } from "#protocol/session-events/envelope.js";
import type { Fact } from "#protocol/session-events/facts.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { cascade } from "./cascade.js";
import { toCommitLine, transition, type Transition } from "./commit.js";

export interface CheckedLine {
  readonly canonical: Transition;
  readonly line: CommitLine<Fact>;
}

/**
 * The only semantic publication boundary. Terminal facts first cascade over
 * their still-open descendants, then the resulting line is schema-checked and
 * replayed through the stream checker seeded from the durable projection.
 */
export function checkedLine(view: SessionView, change: Transition, at: string): CheckedLine {
  const canonical = transition({ events: cascade(view, change.events), messages: change.messages });
  const line = toCommitLine(canonical, at);
  const violations = createStreamChecker({ seed: view, validate: schemaViolation }).check(line, view.position);
  if (violations.length > 0) throw new SessionLineContractError(violations);
  return { canonical, line };
}

export class SessionLineContractError extends Error {
  readonly name = "SessionLineContractError";

  constructor(readonly violations: readonly Violation[]) {
    super(
      `Session event contract: ${violations
        .map(
          (violation) =>
            `${violation.rule} at ${violation.position}:${violation.index ?? "line"}: ${violation.message}`,
        )
        .join("; ")}`,
    );
  }
}
