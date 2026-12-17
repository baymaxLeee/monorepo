export function assertGatewayUrl(value: string): void {
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("AI Gateway URL must use HTTP(S)");
  }
  if (parsed.username || parsed.password) {
    throw new Error("AI Gateway URL must not contain credentials");
  }
}

export const gatewayFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : input.toString();
  assertGatewayUrl(url);
  return fetch(input, { ...init, redirect: "error" });
};
