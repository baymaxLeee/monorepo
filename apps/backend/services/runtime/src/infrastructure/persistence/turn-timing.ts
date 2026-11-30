import { sql } from "drizzle-orm";

import { threadTurns } from "./schema.js";

/** A reaper or waiting-Turn cancellation can finish a Turn after the measuring process has exited. */
export function completedTurnTiming(completedAt: Date, durationMs?: number) {
  return {
    completedAt,
    durationMs:
      durationMs ??
      sql`greatest(0, floor(extract(epoch from (${completedAt.toISOString()}::timestamptz - ${threadTurns.startedAt})) * 1000))::bigint`,
  };
}
