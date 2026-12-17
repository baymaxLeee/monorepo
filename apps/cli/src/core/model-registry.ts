import { AccessTokenRejected } from "@repo/runtime-local/auth";
import { z } from "zod";

const providerSchema = z.object({
  id: z.string().min(1),
  model: z.string(),
  provider_kind: z.string(),
  is_enabled: z.boolean(),
  is_default: z.boolean(),
});
export async function providers(origin: string, token: string, signal: AbortSignal) {
  const response = await fetch(origin + "/api/ai-gateway-server/providers", {
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: { Authorization: "Bearer " + token },
  });
  if (response.status === 401) throw new AccessTokenRejected();
  if (!response.ok) throw new Error("无法加载当前工作区的模型");
  const items = z
    .array(providerSchema)
    .parse(await response.json())
    .filter((item) => item.provider_kind === "chat" && item.is_enabled);
  if (!items.length) throw new Error("当前工作区没有已启用的对话模型");
  return items;
}
export type Provider = z.infer<typeof providerSchema>;

export type LoadModels = (signal?: AbortSignal) => Promise<Provider[]>;
