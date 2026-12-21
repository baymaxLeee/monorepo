/** Only call on owned, acyclic declaration data, never on a caller's objects or executable ports. */
export function freezeDeclaration<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeDeclaration(child);
    Object.freeze(value);
  }
  return value;
}
