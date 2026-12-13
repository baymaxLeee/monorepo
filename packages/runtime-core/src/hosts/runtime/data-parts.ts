import type { DataUIPart } from "ai";

/** Match the SDK's (type, id) equality without reserving delimiters in either field. */
export function dataPartKey(part: Pick<DataUIPart<Record<string, unknown>>, "type" | "id">) {
  return JSON.stringify([part.type, part.id]);
}

/** Keep the position of the first publication and the payload of its latest revision. */
export function reconcileDataParts<T extends { type: string; id?: string }>(placed: readonly T[]): T[] {
  const parts: T[] = [];
  const positions = new Map<string, number>();
  for (const part of placed) {
    if (isIdentifiedDataPart(part)) {
      const key = dataPartKey(part);
      const index = positions.get(key);
      if (index !== undefined) {
        parts[index] = part;
        continue;
      }
      positions.set(key, parts.length);
    }
    parts.push(part);
  }
  return parts;
}

function isIdentifiedDataPart(part: { type: string; id?: string }): part is { type: `data-${string}`; id: string } {
  return part.type.startsWith("data-") && !!part.id;
}
