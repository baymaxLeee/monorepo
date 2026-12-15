export const ARK_DURATION_MIN = 4;
export const ARK_DURATION_MAX = 30;

export function clampArkDuration(value: number): number {
  if (!Number.isFinite(value)) {
    throw new TypeError("video duration must be a finite number");
  }
  const n = Math.round(value);
  return Math.min(ARK_DURATION_MAX, Math.max(ARK_DURATION_MIN, n));
}
