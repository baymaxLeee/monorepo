import type { ApprovalFact } from "./families/approval.js";
import type { AttemptFact } from "./families/attempt.js";
import type { CallFact } from "./families/call.js";
import type { ChildFact } from "./families/child.js";
import type { ContentFact } from "./families/content.js";
import type { ContextFact } from "./families/context.js";
import type { DeliveryFact } from "./families/delivery.js";
import type { EffectFact } from "./families/effect.js";
import type { InteractionFact } from "./families/interaction.js";
import type { ModelFact } from "./families/model.js";
import type { PermissionFact } from "./families/permission.js";
import type { ResponseFact } from "./families/response.js";
import type { SessionFact } from "./families/session.js";
import type { TaskFact } from "./families/task.js";
import type { TurnFact } from "./families/turn.js";
import type { UsageFact } from "./families/usage.js";

/** A decision the machine made, or an observation it accepted. Facts are grouped by commit. */
export type Fact =
  | SessionFact
  | DeliveryFact
  | TurnFact
  | ModelFact
  | ContentFact
  | CallFact
  | AttemptFact
  | ApprovalFact
  | EffectFact
  | PermissionFact
  | TaskFact
  | InteractionFact
  | ResponseFact
  | ChildFact
  | ContextFact
  | UsageFact;

/** The fact of one type. */
export type FactOf<TType extends Fact["type"]> = Extract<Fact, { readonly type: TType }>;
