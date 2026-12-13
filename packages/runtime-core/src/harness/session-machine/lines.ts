import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import type { CommitLine } from "#protocol/session-events/envelope.js";
import type { Fact } from "#protocol/session-events/facts.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { cascade } from "./cascade.js";
import { toRuntimeSessionCommit, transition, type Transition } from "./commit.js";

/**
 * The only semantic publication boundary. Terminal facts first cascade over
 * their still-open descendants, then the resulting line is schema-checked and
 * replayed through the stream checker seeded from the durable projection.
 */
export function checkedCommit(
  view: SessionView,
  change: Transition,
  input: { readonly at: string; readonly commitId: string },
) {
  const commit = toRuntimeSessionCommit(transition(cascade(view, change.events)), input);
  assertSessionLine(view, commit.line);
  return commit;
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

export function assertSessionLine(view: SessionView, line: CommitLine<Fact>, changed?: SessionView) {
  const checker = createStreamChecker({ seed: view, validate: schemaViolation, changed });
  const violations = checker.check(line, view.position);
  if (violations.length) throw new SessionLineContractError(violations);
  return checker.view;
}
