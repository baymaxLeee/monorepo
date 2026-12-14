export const MAX_CONCURRENT_THREADS_PER_SESSION = 4;

// The root is included in the advertised capacity. Only child assignments need admission.
export function ensureExecutionCapacity(active: number, starting: number): void {
  if (active + starting > MAX_CONCURRENT_THREADS_PER_SESSION - 1) throw new Error("agent thread limit reached");
}
