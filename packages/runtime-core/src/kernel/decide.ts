/** Priority at one published journal position, before any host side effect. */
export interface KernelSnapshot {
  readonly pendingInput: boolean;
  readonly hasApprovedCall: boolean;
  readonly awaitsProvider: boolean;
  readonly blocked: boolean;
  readonly budgetBlocked: boolean;
  readonly hasLocalWork: boolean;
  readonly canReceiveMail: boolean;
}

export function decideNext(snapshot: KernelSnapshot) {
  if (snapshot.budgetBlocked) return "park";
  if (snapshot.pendingInput) {
    if (!snapshot.awaitsProvider && !snapshot.hasApprovedCall) return "steer";
    // Keep input admitted until the accepted work and provider receipts are committed.
    if (snapshot.blocked) return "withdraw";
  }
  if (snapshot.blocked) return "park";
  if (snapshot.hasLocalWork) return "execute";
  if (!snapshot.awaitsProvider && snapshot.canReceiveMail) return "receive";
  return "model";
}
