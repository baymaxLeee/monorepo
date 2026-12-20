import { expect, it, vi } from "vitest";

import { PrintMode } from "../src/modes/print-mode.ts";

it("writes sanitized diagnostics to stderr and preserves structured notices in JSON only", () => {
  const warning = { level: "warning", code: "quota", message: "额度不足" } as const;
  const error = { level: "error", code: "failed", message: "失败\u001b[2J" } as const;
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    vi.stubEnv("FORCE_COLOR", undefined);
    vi.stubEnv("NO_COLOR", "1");
    const text = new PrintMode(false);
    text.diagnostic(warning);
    text.diagnostic(error);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map(([line]) => line)).toEqual(["Warning: 额度不足\n", "Error: 失败[2J\n"]);
    stderr.mockClear();
    new PrintMode(true).diagnostic(error);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "notice", ...error }) + "\n");
  } finally {
    vi.unstubAllEnvs();
    stderr.mockRestore();
    stdout.mockRestore();
  }
});

it("keeps prose intact and exposes publications as structured data in JSON", () => {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    const chunk = {
      type: "data-file",
      id: "shot",
      data: { media_type: "image/png", workspace_path: "screenshots/screen.png" },
    } as const;
    const mode = new PrintMode(false);
    mode.onChunk(chunk);
    mode.onChunk({ type: "text-delta", id: "a", delta: "Done" });
    mode.onEnd(null);
    mode.onChunk(chunk);
    mode.onChunk({ type: "text-delta", id: "b", delta: "![View](screenshots/screen.png)" });
    mode.onEnd(null);
    mode.onEnd(null);
    expect(stdout.mock.calls.map(([text]) => text).join("")).toBe("Done\n![View](screenshots/screen.png)\n\n");
    stdout.mockClear();
    new PrintMode(true).onChunk(chunk);
    expect(stdout).toHaveBeenCalledExactlyOnceWith(JSON.stringify(chunk) + "\n");
  } finally {
    stdout.mockRestore();
  }
});
