import { canonicalDigest } from "../canonical.js";
import { projectionDraft, emptySessionView } from "../session-projection/fold.js";
import { activeTurn, responderInAudience, waiting } from "../session-projection/selectors.js";
import type { InteractionRow, SessionView } from "../session-projection/tables.js";
import {
  type Family as TreeFamily,
  TREE_FAMILY,
  isOpen,
  isClosable,
  openRefs,
  openUnder,
  type Ref,
  refOf,
  rowOf,
} from "../session-projection/tree.js";
import { FACT_CATALOG, factEnvelopeViolation } from "./catalog.js";
import type { StoredLine } from "./envelope.js";
import type { Fact } from "./facts.js";
import { APPROVAL_SESSION_OPTION_ID, approvalCacheKeyDigest, responseOutcome } from "./families/approval.js";
import type { CallStartedData } from "./families/call.js";
import { approvedGrantScope } from "./families/permission.js";

/** A way a session stream broke the event contract: where it happened, which rule, and why. */
export interface Violation {
  /** The position of the line that broke the rule. */
  readonly position: number;
  /** The fact's index in its commit; absent for the whole line. */
  readonly index?: number;
  readonly type?: string;
  readonly rule: ViolationRule;
  readonly message: string;
}

/** The contract rule a {@link Violation} broke. */
export type ViolationRule =
  | "envelope"
  | "schema"
  | "introduce-before-reference"
  | "introduced-twice"
  | "one-terminal"
  | "closed-outcome"
  | "closure"
  | "after-session-end"
  | "one-open-turn"
  | "one-open-subject"
  | "one-open-change"
  | "attempts"
  | "paused-on-person"
  | "serves-running-task"
  | "batch-settles-together"
  | "cleared-before-start"
  | "call-intent"
  | "model-output"
  | "model-output-order"
  | "approval-binding"
  | "response-fence"
  | "execution-attempt"
  | "effect-identity"
  | "permission-source";

/** Checks a session stream line by line against the event contract, reporting each {@link Violation}. */
export interface StreamChecker {
  readonly view: SessionView;
  /** Checks the next line. Positions must increase; a repeated position is a duplicate, skipped. */
  check(line: StoredLine, position: number): readonly Violation[];
}

const ID_FIELDS: Readonly<Record<string, TreeFamily>> = {
  attemptId: "attempt",
  callId: "call",
  changeId: "contextChange",
  deliveryId: "delivery",
  effectId: "effect",
  grantId: "permission",
  interactionId: "interaction",
  responseId: "response",
  modelRunId: "modelRun",
  taskId: "task",
  turnId: "turn",
  clearanceInteractionId: "interaction",
  sourceCallId: "call",
  sourceResponseId: "response",
  sourceInteractionId: "interaction",
};

function referencesOf(data: Readonly<Record<string, unknown>>, ownId: string): Ref[] {
  const refs: Ref[] = [];
  for (const [field, value] of Object.entries(data)) {
    if (field === ownId) continue;
    const family = ID_FIELDS[field];
    if (family !== undefined && typeof value === "string") refs.push({ family, id: value });
    if (field === "owner" || field === "subject" || field === "startedBy" || field === "selects") {
      const ref = refOf(value as Readonly<Record<string, string>> | undefined);
      if (ref !== undefined) refs.push(ref);
    }
  }
  return refs;
}

export function createStreamChecker(
  options: {
    readonly validate?: (record: Fact) => string | undefined;
    readonly seed?: SessionView;
    readonly changed?: SessionView;
  } = {},
): StreamChecker {
  const { view, apply } = projectionDraft(options.seed ?? emptySessionView(), options.changed);
  // Track open identities for this replay only. Resolve ancestry against the post-line
  // projection, since a completed model run transfers its calls to the Turn.
  let openRows: Map<string, Ref> | undefined;
  const key = (ref: Ref) => ref.family + ":" + ref.id;
  let lastPosition = view.position - 1;

  return {
    view,
    check(line, position) {
      const violations: Violation[] = [];
      if (position <= lastPosition) return violations;
      lastPosition = position;

      const report = (
        rule: ViolationRule,
        message: string,
        at: { readonly index?: number; readonly type?: string } = {},
      ) => violations.push({ message, position, rule, ...at });

      if (!Array.isArray(line.facts) || line.facts.length === 0) {
        report("envelope", "A commit holds at least one fact.");
        return violations;
      }

      const closed: { readonly ref: Ref | "session"; readonly index: number }[] = [];
      line.facts.forEach((raw, index) => {
        const fact = raw as Fact;
        const at = { index, type: fact?.type };
        const fail = (rule: ViolationRule, message: string) => report(rule, message, at);
        const violation = factEnvelopeViolation(raw);
        if (violation) {
          fail(violation.rule, violation.message);
          return;
        }
        const invalid = options.validate?.(fact);
        if (invalid !== undefined) {
          fail("schema", invalid);
          return;
        }
        if (view.session.status === "ended") {
          fail("after-session-end", `${fact.type} follows session.ended.`);
          return;
        }
        const ended = checkFact(fact, fail);
        if (ended !== undefined) closed.push({ index, ref: ended });
        apply(fact, { at: line.at, position, index });
        if (openRows) {
          const descriptor = FACT_CATALOG[fact.type];
          const family = TREE_FAMILY[descriptor.family];
          const id = (fact.data as Readonly<Record<string, unknown>>)[descriptor.idField];
          if (family && isClosable(family) && typeof id === "string") {
            const ref = { family, id };
            if (descriptor.role === "introduces" && isOpen(view, ref)) openRows.set(key(ref), ref);
            else if (descriptor.role === "terminal" && !isOpen(view, ref)) openRows.delete(key(ref));
          }
        }
      });

      if (violations.some(({ rule }) => rule === "envelope" || rule === "schema" || rule === "closed-outcome"))
        return violations;
      view.position = position + 1;
      checkWaitPromises(line.facts as readonly Fact[], report);
      for (const { index, ref } of closed) {
        const owner = ref === "session" ? "the session" : `${ref.family} "${ref.id}"`;
        if (!openRows) {
          openRows = new Map();
          for (const entry of openRefs(view)) openRows.set(key(entry), entry);
        }
        for (const child of openUnder(view, ref, openRows.values())) {
          report("closure", `${child.family} "${child.id}" is still open when ${owner} ends.`, {
            index,
          });
        }
      }
      return violations;
    },
  };

  function checkFact(fact: Fact, fail: (rule: ViolationRule, message: string) => void): Ref | "session" | undefined {
    const descriptor = FACT_CATALOG[fact.type];
    const data = fact.data as Readonly<Record<string, unknown>>;
    if (fact.type === "session.started") {
      if (view.session.status !== "new") fail("introduced-twice", "session.started appears twice.");
      return undefined;
    }
    if (view.session.status === "new") {
      fail("introduce-before-reference", `${fact.type} precedes session.started.`);
    }
    if (fact.type === "session.ended") return "session";
    for (const ref of referencesOf(data, descriptor.idField)) {
      if (rowOf(view, ref.family, ref.id) === undefined)
        fail("introduce-before-reference", `${fact.type} names ${ref.family} "${ref.id}" before it was introduced.`);
    }
    checkRuntimeInvariant(fact, fail);
    if (fact.type === "turn.started") {
      const open = activeTurn(view);
      if (open !== undefined)
        fail("one-open-turn", `turn ${String(data.turnId)} started while turn ${open.turnId} is open.`);
    }
    if (fact.type === "call.started") checkCleared(fact.data, fail);
    if (fact.type === "call.settled") {
      const call = view.calls[fact.data.callId];
      if (
        call !== undefined &&
        "modelRunId" in call.owner &&
        fact.data.modelOutput === undefined &&
        fact.data.modelOutputRef === undefined
      ) {
        fail("model-output", `model-issued call "${fact.data.callId}" settles without one frozen model output.`);
      }
    }
    if (fact.type === "call.started" && fact.data.taskId !== undefined) {
      if (view.tasks[fact.data.taskId]?.status === "ended")
        fail("serves-running-task", `call.started names task "${fact.data.taskId}" after it ended.`);
    }
    if (fact.type === "task.idled" && view.tasks[fact.data.taskId]?.status !== "running")
      fail("one-terminal", `task.idled names task "${fact.data.taskId}" while it is not running.`);
    if (fact.type === "task.resumed" && view.tasks[fact.data.taskId]?.status !== "idle")
      fail("one-terminal", `task.resumed names task "${fact.data.taskId}" while it is not idle.`);
    const family = TREE_FAMILY[descriptor.family];
    const id = data[descriptor.idField];
    if (family === undefined || typeof id !== "string") return undefined;
    const ref = { family, id };
    const row = rowOf(view, family, id);
    switch (descriptor.role) {
      case "introduces":
        if (row !== undefined) fail("introduced-twice", `${fact.type} introduces ${family} "${id}" again.`);
        return undefined;
      case "complete": {
        if (row !== undefined) fail("one-terminal", `${family} "${id}" completes twice.`);
        const owner =
          data.modelRunId !== undefined
            ? refOf({ modelRunId: String(data.modelRunId) })
            : refOf(fact.scope?.turnId === undefined ? undefined : { turnId: fact.scope.turnId });
        if (owner === undefined) {
          fail("schema", `${family} "${id}" names no run, and its scope names no turn.`);
          return undefined;
        }
        if (rowOf(view, owner.family, owner.id) === undefined) {
          if (data.modelRunId === undefined)
            fail("introduce-before-reference", `${family} "${id}" names turn "${owner.id}" before it was introduced.`);
        } else if (!isOpen(view, owner))
          fail("closure", `${family} "${id}" completes after its ${owner.family} settled.`);
        return undefined;
      }
      case "updates":
        if (row === undefined)
          fail("introduce-before-reference", `${fact.type} names ${family} "${id}" before it was introduced.`);
        else if (!isOpen(view, ref)) fail("one-terminal", `${fact.type} updates ${family} "${id}" after it ended.`);
        else checkAttempt(fact, fail);
        return undefined;
      case "terminal":
        if (row === undefined) {
          fail("introduce-before-reference", `${fact.type} ends ${family} "${id}" before it was introduced.`);
          return undefined;
        }
        if (!isOpen(view, ref)) {
          fail("one-terminal", `${fact.type} ends ${family} "${id}" a second time.`);
          return undefined;
        }
        return ref;
      default:
        return undefined;
    }
  }

  function occupied(modelRunId: string, ordinal: number) {
    return (
      Object.values(view.contentParts).some((part) => part.modelRunId === modelRunId && part.ordinal === ordinal) ||
      Object.values(view.calls).some(
        (call) =>
          ("modelRunId" in call.owner && call.owner.modelRunId === modelRunId && call.ordinal === ordinal) ||
          (call.providerResult?.modelRunId === modelRunId && call.providerResult.ordinal === ordinal),
      )
    );
  }

  function checkRuntimeInvariant(fact: Fact, fail: (rule: ViolationRule, message: string) => void): void {
    switch (fact.type) {
      case "child.sent": {
        const child = view.childSessions[fact.data.sessionId];
        if (!child) fail("introduce-before-reference", "Child delivery requires an open child Session.");
        else if (child.deliveries?.some((item) => item.deliveryId === fact.data.childDeliveryId))
          fail("introduced-twice", "Child delivery has already been sent.");
        return;
      }
      case "approval.revoked": {
        if (view.approvalGrants[fact.data.grantId]?.status !== "active")
          fail("approval-binding", "Only an active approval grant can be revoked.");
        return;
      }
      case "approval.granted": {
        const grant = fact.data;
        const response = view.responses[grant.sourceResponseId];
        const interaction = view.interactions[grant.sourceInteractionId];
        const binding = interaction?.approvalBinding;
        const tool = binding && view.calls[binding.callId]?.capability.name;
        if (
          !binding ||
          !tool ||
          interaction?.request.kind !== "approval" ||
          interaction.outcome !== "accepted" ||
          !interaction.cause ||
          !("responseId" in interaction.cause) ||
          interaction.cause.responseId !== grant.sourceResponseId ||
          response?.interactionId !== interaction.interactionId ||
          response.outcome !== "applied" ||
          response.value?.optionId !== APPROVAL_SESSION_OPTION_ID ||
          grant.expiresAt !== interaction.expiresAt ||
          binding.policyRevision !== grant.policyRevision ||
          canonicalDigest(grant.cacheKey) !== grant.cacheKeyDigest ||
          approvalCacheKeyDigest({ ...binding, toolName: tool }) !== grant.cacheKeyDigest ||
          Object.values(view.approvalGrants).some((existing) => existing.sourceResponseId === grant.sourceResponseId)
        ) {
          fail(
            "approval-binding",
            "An approval grant must match its accepted session decision, action, authority and policy.",
          );
        }
        return;
      }
      case "context.started": {
        if (Object.values(view.contextChanges).some((change) => change.status === "running"))
          fail("one-open-change", "A context change is already running.");
        return;
      }
      case "task.started": {
        const { callId } = fact.data.startedBy;
        if (!view.calls[callId] || Object.values(view.tasks).some((task) => task.startedBy.callId === callId))
          fail("serves-running-task", "A task must have its own issuing call.");
        return;
      }
      case "call.requested": {
        if (
          !("modelRunId" in fact.data.owner) &&
          Object.values(view.calls).some(
            (call) =>
              call.ordinal === fact.data.ordinal && canonicalDigest(call.owner) === canonicalDigest(fact.data.owner),
          )
        )
          fail("model-output-order", "A call reuses its issuer's ordinal.");
        if (fact.data.input !== undefined && fact.data.inputDigest !== canonicalDigest(fact.data.input)) {
          fail("call-intent", `call "${fact.data.callId}" input digest does not match its input.`);
        }
        if ("modelRunId" in fact.data.owner) {
          const modelRunId = fact.data.owner.modelRunId;
          if (occupied(modelRunId, fact.data.ordinal)) {
            fail("model-output-order", `call "${fact.data.callId}" reuses ModelRun part ordinal ${fact.data.ordinal}.`);
          }
        }
        return;
      }
      case "content.completed": {
        if (fact.data.modelRunId === undefined) {
          if (fact.data.ordinal !== undefined) {
            fail("model-output-order", `turn-owned content "${fact.data.partId}" has a ModelRun ordinal.`);
          }
          return;
        }
        if (fact.data.ordinal === undefined) {
          fail("model-output-order", `ModelRun content "${fact.data.partId}" has no part ordinal.`);
          return;
        }
        if (occupied(fact.data.modelRunId, fact.data.ordinal)) {
          fail(
            "model-output-order",
            `content "${fact.data.partId}" reuses ModelRun part ordinal ${fact.data.ordinal}.`,
          );
        }
        return;
      }
      case "interaction.opened": {
        const target = fact.data.request.networkTarget;
        if (
          Object.values(view.interactions).some(
            (row) =>
              row.status === "open" &&
              canonicalDigest(row.subject) === canonicalDigest(fact.data.subject) &&
              (!target ||
                !row.request.networkTarget ||
                canonicalDigest(row.request.networkTarget) === canonicalDigest(target)),
          )
        )
          fail("one-open-subject", "An interaction is already open for this subject.");
        if (fact.data.request.kind === "network-approval" || target) {
          const attempt = target && view.attempts[target.attemptId];
          if (
            fact.data.request.kind !== "network-approval" ||
            !target ||
            !attempt ||
            attempt.status !== "running" ||
            !("callId" in fact.data.subject) ||
            attempt.callId !== fact.data.subject.callId ||
            !attempt.plan.environment ||
            typeof attempt.plan.environment !== "object" ||
            !("id" in attempt.plan.environment) ||
            attempt.plan.environment.id !== target.environmentId ||
            attempt.plan.tool.name !== "bash"
          ) {
            fail(
              "approval-binding",
              "Network approval requires its running Bash attempt and exact execution environment.",
            );
          }
        }
        const hasApprovalExecutionBinding =
          fact.data.approvalBinding !== undefined || fact.data.approvalPlan !== undefined;
        if (fact.data.request.kind === "permission-grant") {
          if (hasApprovalExecutionBinding) {
            fail(
              "approval-binding",
              `permission interaction "${fact.data.interactionId}" carries an approval execution binding.`,
            );
          }
          if (
            fact.data.permissionBinding === undefined ||
            fact.data.permissionBinding.authorityDigest !== canonicalDigest(fact.data.permissionBinding.authority)
          ) {
            fail(
              "permission-source",
              `permission interaction "${fact.data.interactionId}" has no exact authority binding.`,
            );
          }
          return;
        }
        if (fact.data.request.kind !== "approval") {
          if (hasApprovalExecutionBinding) {
            fail(
              "approval-binding",
              `non-approval interaction "${fact.data.interactionId}" carries an approval execution binding.`,
            );
          }
          if (fact.data.permissionBinding !== undefined) {
            fail(
              "permission-source",
              `non-permission interaction "${fact.data.interactionId}" carries a permission authority binding.`,
            );
          }
          return;
        }
        const binding = fact.data.approvalBinding;
        const plan = fact.data.approvalPlan;
        const callId = "callId" in fact.data.subject ? fact.data.subject.callId : undefined;
        const call = callId === undefined ? undefined : view.calls[callId];
        if (
          binding === undefined ||
          plan === undefined ||
          call === undefined ||
          binding.callId !== callId ||
          binding.inputDigest !== call.inputDigest ||
          binding.actionDigest !== canonicalDigest(plan.action) ||
          binding.authorityDigest !== canonicalDigest(plan.authority) ||
          binding.policyRevision !== plan.policyRevision
        ) {
          fail(
            "approval-binding",
            `approval "${fact.data.interactionId}" is not bound to the exact Call input and frozen execution plan.`,
          );
        }
        if (fact.data.permissionBinding !== undefined) {
          fail(
            "permission-source",
            `approval interaction "${fact.data.interactionId}" carries a permission authority binding.`,
          );
        }
        return;
      }
      case "response.submitted": {
        if (fact.data.valueDigest !== canonicalDigest(fact.data.value ?? null)) {
          fail("response-fence", `response "${fact.data.responseId}" value digest does not match its value.`);
        }
        const existing = Object.values(view.responses).find(
          (response) =>
            response.interactionId === fact.data.interactionId && response.idempotencyKey === fact.data.idempotencyKey,
        );
        if (
          existing !== undefined &&
          (existing.responseId !== fact.data.responseId ||
            existing.valueDigest !== fact.data.valueDigest ||
            existing.subjectRevision !== fact.data.subjectRevision)
        ) {
          fail(
            "response-fence",
            `response idempotency key for "${fact.data.interactionId}" was reused with different content.`,
          );
        }
        return;
      }
      case "response.admitted": {
        const response = view.responses[fact.data.responseId];
        const interaction = response === undefined ? undefined : view.interactions[response.interactionId];
        if (
          response === undefined ||
          interaction?.status !== "open" ||
          !responderInAudience(interaction, view.deliveries[response.deliveryId]?.principal) ||
          response.subjectRevision !== interaction.subjectRevision
        ) {
          fail("response-fence", `response "${fact.data.responseId}" was admitted outside its open subject revision.`);
        }
        return;
      }
      case "interaction.settled": {
        if (fact.data.outcome !== "accepted" && fact.data.outcome !== "declined") return;
        const interaction = view.interactions[fact.data.interactionId];
        const responseId =
          fact.data.cause !== undefined && "responseId" in fact.data.cause ? fact.data.cause.responseId : undefined;
        const response = responseId === undefined ? undefined : view.responses[responseId];
        if (
          interaction === undefined ||
          response?.status !== "admitted" ||
          response.interactionId !== interaction.interactionId ||
          response.subjectRevision !== interaction.subjectRevision ||
          responseOutcome(interaction, response.value?.optionId) !== fact.data.outcome
        ) {
          fail(
            "response-fence",
            `interaction "${fact.data.interactionId}" settled without its admitted exact response.`,
          );
        }
        return;
      }
      case "attempt.prepared": {
        const call = view.calls[fact.data.callId];
        const attempts = Object.values(view.attempts)
          .filter((attempt) => attempt.callId === fact.data.callId)
          .sort((left, right) => left.ordinal - right.ordinal);
        if (
          call === undefined ||
          fact.data.plan.callId !== call.callId ||
          fact.data.plan.inputDigest !== call.inputDigest ||
          fact.data.plan.tool.name !== call.capability.name ||
          fact.data.plan.tool.catalogRevision !== call.catalogRevision ||
          fact.data.plan.modelRunId !== ("modelRunId" in call.owner ? call.owner.modelRunId : null) ||
          fact.data.plan.policyRevision !== fact.data.policyRevision ||
          fact.data.plan.actionDigest !== fact.data.actionDigest ||
          fact.data.plan.authorityDigest !== fact.data.authorityDigest ||
          fact.data.plan.sandboxProfile !== fact.data.sandboxProfile ||
          fact.data.plan.workspaceGeneration !== fact.data.workspaceGeneration ||
          attempts.some((attempt) => attempt.status !== "settled") ||
          fact.data.ordinal !== attempts.length + 1
        ) {
          fail("execution-attempt", `attempt "${fact.data.attemptId}" is not the next exclusive Attempt for its Call.`);
        }
        if (fact.data.clearanceInteractionId !== undefined) {
          const approval = view.interactions[fact.data.clearanceInteractionId];
          if (
            approval?.status !== "settled" ||
            approval.outcome !== "accepted" ||
            attempts.some((attempt) => attempt.clearanceInteractionId === fact.data.clearanceInteractionId) ||
            approval.approvalPlan?.workspaceGeneration !== fact.data.workspaceGeneration ||
            canonicalDigest(approval.approvalPlan) !== canonicalDigest(fact.data.plan) ||
            approval.approvalPlan.sandboxProfile !== fact.data.sandboxProfile ||
            approval.approvalBinding?.callId !== fact.data.callId ||
            approval.approvalBinding.actionDigest !== fact.data.actionDigest ||
            approval.approvalBinding.authorityDigest !== fact.data.authorityDigest ||
            approval.approvalBinding.policyRevision !== fact.data.policyRevision
          ) {
            fail("execution-attempt", `attempt "${fact.data.attemptId}" has no matching accepted clearance.`);
          }
        }
        return;
      }
      case "call.settled": {
        const call = view.calls[fact.data.callId];
        const result = fact.data.providerResult;
        if (result) {
          const issuer = call && "modelRunId" in call.owner && view.modelRuns[call.owner.modelRunId];
          const receiver = view.modelRuns[result.modelRunId];
          if (
            call?.executionOwner !== "provider" ||
            !issuer ||
            !("turnId" in issuer.owner) ||
            receiver?.status !== "running" ||
            !("turnId" in receiver.owner) ||
            receiver.owner.turnId !== issuer.owner.turnId ||
            issuer.introducedAt > receiver.introducedAt ||
            (issuer.modelRunId === result.modelRunId && call.ordinal >= result.ordinal) ||
            occupied(result.modelRunId, result.ordinal) ||
            fact.data.terminalAttemptId !== undefined
          ) {
            fail("model-output-order", "Provider result must follow its call at a unique ordinal in the same Turn.");
          }
        } else if (
          call?.executionOwner === "provider" &&
          (fact.data.outcome === "completed" || fact.data.outcome === "failed")
        ) {
          fail("model-output-order", "A completed provider result has no SDK response position.");
        }
        if (fact.data.terminalAttemptId === undefined) return;
        const attempt = view.attempts[fact.data.terminalAttemptId];
        if (
          attempt?.status !== "settled" ||
          attempt.callId !== fact.data.callId ||
          attempt.outcome === "sandbox-denied"
        ) {
          fail("execution-attempt", `call "${fact.data.callId}" names a non-terminal execution Attempt.`);
        }
        return;
      }
      case "effect.claimed": {
        const attempt = view.attempts[fact.data.attemptId];
        const duplicate = Object.values(view.effects).find((effect) => effect.operationId === fact.data.operationId);
        if (
          attempt?.status !== "running" ||
          attempt.callId !== fact.data.callId ||
          attempt.plan.operationId !== fact.data.operationId ||
          attempt.plan.effectClass !== fact.data.effectClass ||
          duplicate !== undefined
        ) {
          fail("effect-identity", `effect "${fact.data.effectId}" is not a unique operation of a running Attempt.`);
        }
        return;
      }
      case "permission.granted": {
        const call = view.calls[fact.data.sourceCallId];
        if (
          Object.values(view.permissionGrants).some((grant) => grant.sourceCallId === fact.data.sourceCallId) ||
          call?.capability.name !== "request_permissions" ||
          call.outcome !== "completed" ||
          !call.cause ||
          canonicalDigest(call.output ?? null) !==
            canonicalDigest({ scope: fact.data.scope, permissions: fact.data.authority }) ||
          canonicalDigest(fact.data.authority) !== fact.data.authorityDigest
        ) {
          fail("permission-source", "grant requires its settled permission Call");
          return;
        }
        if ("policy" in call.cause) {
          if (call.cause.policy !== fact.data.policyRevision || fact.data.scope !== "turn")
            fail("permission-source", "automatic grant must match its policy and Turn");
          return;
        }
        const accepted = "responseId" in call.cause && view.responses[call.cause.responseId];
        const interaction = accepted ? view.interactions[accepted.interactionId] : undefined;
        if (
          !accepted ||
          accepted.status !== "settled" ||
          accepted.outcome !== "applied" ||
          interaction?.request.kind !== "permission-grant" ||
          interaction.status !== "settled" ||
          interaction.outcome !== "accepted" ||
          !("callId" in interaction.subject) ||
          interaction.subject.callId !== call.callId ||
          !interaction.cause ||
          !("responseId" in interaction.cause) ||
          interaction.cause.responseId !== accepted.responseId ||
          !interaction.permissionBinding ||
          approvedGrantScope(accepted.value?.data) !== fact.data.scope ||
          canonicalDigest(interaction.permissionBinding.authority) !== fact.data.authorityDigest ||
          interaction.permissionBinding.authorityDigest !== fact.data.authorityDigest ||
          interaction.permissionBinding.policyRevision !== fact.data.policyRevision ||
          fact.data.authorityDigest !== canonicalDigest(fact.data.authority)
        ) {
          fail("permission-source", `permission "${fact.data.grantId}" has no matching accepted grant Interaction.`);
        }
        return;
      }
      default:
        return;
    }
  }

  function checkWaitPromises(
    facts: readonly Fact[],
    report: (rule: ViolationRule, message: string, at: { readonly index: number }) => void,
  ): void {
    facts.forEach((fact, index) => {
      const turnId =
        fact?.type === "delivery.settled" && fact.data.outcome === "awaiting-input" ? fact.data.turnId : undefined;
      if (turnId !== undefined && waiting(view, turnId)?.on !== "interaction")
        report("paused-on-person", `${fact.type} announces a wait turn ${turnId} doesn't have.`, {
          index,
        });
      if (fact?.type !== "interaction.settled") return;
      if (fact.data.outcome !== "accepted" && fact.data.outcome !== "declined") return;
      const own = (row: InteractionRow | undefined) => row?.request.kind === "approval";
      const row = view.interactions[fact.data.interactionId];
      if (!own(row)) return;
      const open = Object.values(view.interactions).filter(
        (other) => own(other) && other.introducedAt === row!.introducedAt && other.status === "open",
      );
      if (open.length > 0)
        report("batch-settles-together", `"${row!.interactionId}" settled apart from its batch.`, {
          index,
        });
    });
  }

  function checkCleared(data: CallStartedData, fail: (rule: ViolationRule, message: string) => void): void {
    const { callId, clearedBy } = data;
    const own = Object.values(view.interactions)
      .filter((row) => row.request.kind === "approval" && "callId" in row.subject && row.subject.callId === callId)
      .sort((a, b) => a.introducedAt - b.introducedAt);
    const named = clearedBy !== undefined && "interactionId" in clearedBy ? clearedBy.interactionId : undefined;
    const latest = own.at(-1);
    if (latest === undefined) {
      if (named !== undefined)
        fail("cleared-before-start", `call "${callId}" names "${named}", not an approval of it.`);
      return;
    }
    if (own.some((row) => row.status === "open"))
      fail("cleared-before-start", `call "${callId}" starts while its approval is open.`);
    else if (latest.outcome !== "accepted")
      fail("cleared-before-start", `call "${callId}" starts after its approval settled "${String(latest.outcome)}".`);
    else if (named !== latest.interactionId)
      fail(
        "cleared-before-start",
        `call "${callId}" starts cleared by ${JSON.stringify(clearedBy ?? null)}, not by its approval "${latest.interactionId}".`,
      );
  }

  function checkAttempt(fact: Fact, fail: (rule: ViolationRule, message: string) => void): void {
    if (fact.type !== "model.started" && fact.type !== "model.retried") return;
    const { attempt, modelRunId } = fact.data;
    const current = view.modelRuns[modelRunId]?.attempt;
    if (fact.type === "model.started" && current !== undefined && attempt <= current)
      fail("attempts", `run "${modelRunId}" starts attempt ${attempt} after attempt ${current}.`);
    if (fact.type === "model.retried" && attempt !== current)
      fail("attempts", `run "${modelRunId}" retries attempt ${attempt}, but its current is ${current}.`);
  }
}
