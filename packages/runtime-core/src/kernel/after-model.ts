export interface AfterModelDecisionInput {
  readonly finishReason: string | undefined;
  readonly hasQueuedTurnInput: boolean;
  readonly lastResponseRoleIsTool: boolean;
  readonly outcomeEndsResponse: boolean;
  readonly hasRunningTasks: boolean;
}

export function decideAfterModel(input: AfterModelDecisionInput) {
  if (input.lastResponseRoleIsTool || input.outcomeEndsResponse || input.hasQueuedTurnInput) return "continue";
  if (input.hasRunningTasks) return "hold_tasks";
  return input.finishReason === "length" ? "retry_length" : "settle_turn";
}
