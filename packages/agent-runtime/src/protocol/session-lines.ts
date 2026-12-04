import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { isFactType } from "#protocol/session-events/catalog.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";

export function eventsOfLine(line: StoredLine, position: number): SessionStreamEvent[] {
  const events: SessionStreamEvent[] = [];
  line.facts.forEach((raw, index) => {
    if (raw === null || typeof raw !== "object") return;
    const record = raw as SessionEvent;
    if (!isFactType(record.type)) return;
    events.push({
      ...record,
      meta: { at: line.at, endOfLine: false, position: { index, line: position } },
    } as SessionStreamEvent);
  });
  const last = events.at(-1);
  if (last !== undefined) {
    events[events.length - 1] = { ...last, meta: { ...last.meta, endOfLine: true } };
  }
  return events;
}
