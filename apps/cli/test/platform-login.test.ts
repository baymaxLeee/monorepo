import { deployedPlatform, localPlatform } from "@repo/runtime-local/platform-url";
import { afterEach, expect, it, vi } from "vitest";

import { parseCliArgs } from "../src/cli/args.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.skipIf(process.platform !== "darwin")("uses the same platform as Desktop and requires opt-in for HTTP", async () => {
  vi.stubEnv("COMER_PLATFORM_URL", undefined);
  const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const login = async (...options: string[]) => (await parseCliArgs(["login", ...options]))!.origin;
  expect(await login()).toBe(localPlatform);
  expect(await login("--vps")).toBe(deployedPlatform);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP"));
  await expect(login("--vps", "--origin", "https://example.test")).rejects.toThrow();
  vi.stubEnv("COMER_PLATFORM_URL", "https://example.test/");
  expect(await login()).toBe("https://example.test");
  expect(await login("--origin", "https://other.test")).toBe("https://other.test");
  await expect(login("--origin", "http://example.test")).rejects.toThrow("HTTPS");
  expect(await login("--origin", "http://example.test", "--allow-http")).toBe("http://example.test");
});
