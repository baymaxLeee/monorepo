import { request } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { ManagedNetworkProxy } from "../electron/runtime/network-proxy";

const proxies: ManagedNetworkProxy[] = [];

afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
});

function throughProxy(proxy: ManagedNetworkProxy): Promise<number | undefined> {
  const url = new URL(proxy.url);
  const authorization = `Basic ${Buffer.from(`${url.username}:${url.password}`).toString("base64")}`;
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: url.hostname,
        port: Number(url.port),
        method: "GET",
        path: "http://1.1.1.1/",
        headers: { "proxy-authorization": authorization },
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
      },
    );
    outgoing.once("error", reject);
    outgoing.end();
  });
}

describe("managed network proxy review fan-in", () => {
  it("lets concurrent exact-endpoint sockets reach the shared Runtime review together", async () => {
    let reviews = 0;
    let decide!: (allow: boolean) => void;
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve;
    });
    const proxy = await ManagedNetworkProxy.open(
      "environment",
      { type: "managed", endpoints: [] },
      () => undefined,
      async () => {
        reviews++;
        return decision;
      },
    );
    proxies.push(proxy);

    const first = throughProxy(proxy);
    const second = throughProxy(proxy);
    await expect.poll(() => reviews).toBe(2);
    decide(false);

    await expect(Promise.all([first, second])).resolves.toEqual([403, 403]);
  });
});
