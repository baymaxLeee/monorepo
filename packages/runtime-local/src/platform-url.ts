export const localPlatform = "http://localhost:3000";
export const deployedPlatform = "http://124.222.245.5:8080";

export interface PackagedPlatform {
  url: string;
  prompt?: boolean;
  embedded?: boolean;
  allowHttp?: boolean;
}

export function platformLaunch(
  requestedUrl: string | undefined,
  packaged: PackagedPlatform | null,
  allowHttp: boolean,
): { url: string; allowHttp: boolean; prompt: boolean; embedded: boolean } {
  if (requestedUrl) return { url: requestedUrl, allowHttp, prompt: false, embedded: false };
  return {
    url: packaged?.url ?? localPlatform,
    allowHttp: allowHttp || packaged?.allowHttp === true,
    prompt: packaged?.prompt === true,
    embedded: packaged?.embedded === true,
  };
}

export function platformUrl(raw: string, allowHttp = false): URL {
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash) throw new Error("Comer 地址不能包含凭据、查询参数或片段");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (local || allowHttp)))
    throw new Error("远程 Comer 请使用 HTTPS；受控 HTTP 验证需显式传入 --allow-http");
  if (url.pathname !== "/") throw new Error("请填写 Comer 的根地址");
  return url;
}
