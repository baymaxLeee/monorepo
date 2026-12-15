// The single-VPS test deployment is the only non-loopback HTTP exception.
export const defaultPlatform = "http://124.222.245.5:8080";

export function platformUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash) throw new Error("Comer 地址不能包含凭据、查询参数或片段");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || url.origin === defaultPlatform)))
    throw new Error("远程 Comer 站点必须使用 HTTPS");
  if (url.pathname !== "/") throw new Error("请填写 Comer 的根地址");
  return url;
}

export function configuredPlatform(): URL {
  return platformUrl(process.env.COMER_PLATFORM_URL ?? defaultPlatform);
}
