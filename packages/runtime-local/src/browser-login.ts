import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// Adapted from the Apache-2.0 login server and OAuth helpers. See NOTICE.

export async function browserGrant(
  origin: string,
  signal: AbortSignal,
  openBrowser: (url: string) => void | Promise<void>,
) {
  const verifier = randomBytes(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  const pending = Promise.withResolvers<string>();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
  const stop = () => pending.reject(new Error("登录已取消或超时，请重新登录"));
  let host = "";
  let received = false;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const params = new URLSearchParams(req.url?.slice("/auth/callback?".length));
    const code = params.get("code");
    if (
      received ||
      req.method !== "GET" ||
      req.headers.host !== host ||
      !req.url?.startsWith("/auth/callback?") ||
      params.getAll("state").length !== 1 ||
      params.get("state") !== state ||
      params.getAll("code").length + params.getAll("error").length !== 1 ||
      (!params.has("error") && !/^[\w-]{43}$/.test(code ?? ""))
    ) {
      res.writeHead(400).end("无效的登录请求");
      return;
    }
    received = true;
    res.end("请返回 Baymax 查看登录结果。", () => {
      if (params.has("error")) stop();
      else pending.resolve(code!);
    });
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("无法启动登录回调");
    const port = String(address.port);
    host = "127.0.0.1:" + port;
    const redirect_uri = "http://" + host + "/auth/callback";
    const client_id = "baymax";
    const url = new URL("/oauth/authorize", origin);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    }).toString();
    timeout.addEventListener("abort", stop, { once: true });
    timeout.throwIfAborted();
    void Promise.resolve(openBrowser(url.href)).catch(pending.reject);
    return {
      grant_type: "authorization_code",
      client_id,
      code: await pending.promise,
      redirect_uri,
      code_verifier: verifier,
    };
  } finally {
    timeout.removeEventListener("abort", stop);
    server.close();
    server.closeAllConnections();
  }
}
