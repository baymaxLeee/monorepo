import { createHash } from "node:crypto";

function canonicalValue(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("canonical values cannot contain non-finite numbers");
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item, seen));
  if (typeof value !== "object") {
    throw new TypeError(`canonical values cannot contain ${typeof value}`);
  }
  if (seen.has(value)) throw new TypeError("canonical values cannot contain cycles");
  seen.add(value);
  const record = value as Readonly<Record<string, unknown>>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const item = record[key];
    if (item !== undefined) result[key] = canonicalValue(item, seen);
  }
  seen.delete(value);
  return result;
}

export function canonicalDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(value, new Set())))
    .digest("hex");
}

// Adapted under the MIT license. See NOTICE.
/** Objects `freezeJson()` froze with everything in them. `Object.isFrozen()` holds for shallow freezes too. */
const deeplyFrozen = new WeakSet<object>();

/** Freeze a JSON value and everything in it. */
export function freezeJson<T>(value: T): T {
  if (value === null || typeof value !== "object" || deeplyFrozen.has(value)) return value;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
  deeplyFrozen.add(value);
  return value;
}

/** Copy a policy value before it crosses an asynchronous review or host boundary. */
export function frozenSnapshot<T>(value: T): T {
  return freezeJson(structuredClone(value));
}
