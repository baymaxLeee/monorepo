import { afterEach, expect, it, vi } from "vitest";

import { help, parseCliArgs } from "../src/cli/args.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.skipIf(process.platform !== "darwin")(
  "uses one platform for login, work and logout without a running dev stack",
  async () => {
    vi.stubEnv("COMER_PLATFORM_URL", undefined);
    const warning = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const commands = [["login"], ["list"], ["exec", "--provider", "fixture", "test"], ["logout"]];
    for (const args of commands) expect((await parseCliArgs(args))!.origin).toBe("http://124.222.245.5:8080");
    expect(warning).toHaveBeenCalledTimes(commands.length);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("HTTP"));

    vi.stubEnv("COMER_PLATFORM_URL", "https://example.test/");
    for (const args of commands) expect((await parseCliArgs(args))!.origin).toBe("https://example.test");
    vi.stubEnv("COMER_PLATFORM_URL", "http://example.test");
    await expect(parseCliArgs(["login"])).rejects.toThrow("HTTPS");
  },
);

it("does not offer a platform selector", async () => {
  for (const flag of ["--origin", "--vps", "--allow-http"]) {
    expect(help).not.toContain(flag);
    await expect(parseCliArgs(["login", flag])).rejects.toMatchObject({ code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
  }
});
