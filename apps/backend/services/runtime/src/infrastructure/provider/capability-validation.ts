import { RequestError } from "../../application/errors.js";
import { mediaProviderCapabilitySchema, type MediaProviderCapability } from "./capability.js";
import { assertGatewayUrl } from "./provider-url.js";

export async function validateMediaProviderCapability(
  rawCapability: unknown,
  expectedKind: MediaProviderCapability["providerKind"],
): Promise<MediaProviderCapability> {
  const capability = mediaProviderCapabilitySchema.parse(rawCapability);
  if (capability.providerKind !== expectedKind) {
    throw new RequestError(`${expectedKind} provider capability is required`);
  }
  try {
    assertGatewayUrl(capability.baseUrl);
  } catch (error) {
    throw new RequestError(`AI Gateway URL is not allowed: ${String(error)}`);
  }
  return capability;
}
