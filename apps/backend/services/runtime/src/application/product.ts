// Product roots use disjoint identifiers. Delegated sessions resolve through their root.
export function isCanvasSession(id: string) {
  return /^cv[0-9a-f]{30}$/.test(id);
}
export function sessionProduct(id: string) {
  return isCanvasSession(id) ? "canvas" : "chat";
}
