import { InnerApiCaller, insecureChannelCredentials } from "@backend/inner-api/client";
import {
  CapabilityServiceClient,
  ProviderKind,
  type IssueProviderCapabilityResponse,
  type ListProviderCatalogResponse,
} from "@backend/inner-api/gen/ai_gateway/v1/ai_gateway";
import { assertGatewayUrl } from "@backend/platform-node/provider-url";

import {
  mediaProviderCapabilitySchema,
  type Actor,
  type MediaCapabilities,
  type MediaProviderCapability,
} from "../../application/capability.js";
import { RequestError } from "../../application/errors.js";
import { getWorkerSettings } from "../../config/worker.js";

let connection: InstanceType<typeof CapabilityServiceClient> | undefined;
function gateway() {
  const settings = getWorkerSettings();
  return {
    client: (connection ??= new CapabilityServiceClient(settings.aiGatewayRpcTarget, insecureChannelCredentials)),
    caller: new InnerApiCaller("tools", settings.internalApiToken, 30_000),
  };
}
export async function availableMedia(actor: Actor): Promise<MediaCapabilities> {
  const { client, caller } = gateway();
  const result = await caller.unary<ListProviderCatalogResponse>((m, o, cb) =>
    client.listProviderCatalog({ actor }, m, o, cb),
  );
  return {
    providers: result.providers
      .filter(
        (p) =>
          p.isEnabled &&
          (p.providerKind === ProviderKind.PROVIDER_KIND_IMAGE || p.providerKind === ProviderKind.PROVIDER_KIND_VIDEO),
      )
      .map((p) => ({
        actor,
        id: p.id,
        model: p.model,
        isDefault: p.isDefault,
        providerKind: p.providerKind === ProviderKind.PROVIDER_KIND_IMAGE ? "image" : "video",
      })),
  };
}
export async function validateMediaProviderCapability(
  raw: unknown,
  expectedKind: MediaProviderCapability["providerKind"],
  management = false,
) {
  const ref = mediaProviderCapabilitySchema.parse(raw);
  const kind = expectedKind === "image" ? ProviderKind.PROVIDER_KIND_IMAGE : ProviderKind.PROVIDER_KIND_VIDEO;
  if (ref.providerKind !== expectedKind) throw new RequestError("unexpected provider kind");
  const { client, caller } = gateway();
  const { provider } = await caller.unary<IssueProviderCapabilityResponse>((m, o, cb) =>
    client.issueProviderCapability(
      {
        actor: ref.actor,
        providerId: ref.id,
        kind,
        productKey: "tools",
        mediaTaskManagement: management,
      },
      m,
      o,
      cb,
    ),
  );
  if (!provider || provider.id !== ref.id || provider.providerKind !== kind || provider.model !== ref.model)
    throw new RequestError("media binding changed");
  assertGatewayUrl(provider.gatewayBaseUrl);
  return { model: provider.model, baseUrl: provider.gatewayBaseUrl, accessToken: provider.accessToken };
}

export function resolveToolActor(grant: string): Promise<Actor> {
  const { client, caller } = gateway();
  return caller.unary<Actor>((m, o, cb) => client.resolveToolGrant({ grant }, m, o, cb));
}
