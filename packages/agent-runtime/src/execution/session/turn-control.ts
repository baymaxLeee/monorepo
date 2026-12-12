/** A Stop belongs to the logical Turn. Shutdown and losing a fence only
 * terminate the current physical owner. */
export class TurnAbortError extends Error {
  override readonly name = "AbortError";
  constructor(readonly kind: "user-cancelled" | "host-shutdown" | "ownership-lost") {
    super(kind);
  }
}

export function turnAbortKind(signal: AbortSignal): TurnAbortError["kind"] | undefined {
  return signal.reason instanceof TurnAbortError ? signal.reason.kind : undefined;
}
