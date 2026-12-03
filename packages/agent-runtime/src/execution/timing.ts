/** A resumed Turn includes the time before this attempt, including waits for user input. */
export function startTurnTimer(startedAt: string): () => number {
  const elapsedBeforeAttempt = Math.max(0, Date.now() - Date.parse(startedAt));
  const attemptStart = performance.now();
  return () => elapsedBeforeAttempt + Math.floor(performance.now() - attemptStart);
}
