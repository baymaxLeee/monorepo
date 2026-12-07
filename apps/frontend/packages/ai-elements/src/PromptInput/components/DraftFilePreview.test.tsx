import { render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { DraftFilePreview } from "./DraftFilePreview";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("large text attachments stay downloadable without starting an unbounded preview read", async () => {
  const file = new File([new Uint8Array(2 * 1024 * 1024 + 1)], "large.md", { type: "text/markdown" });
  const readText = vi.spyOn(file, "text").mockResolvedValue("must not be read");
  const createObjectURL = vi.fn(() => "blob:large");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));

  render(<DraftFilePreview file={file} onClose={vi.fn()} />);

  expect(await screen.findByText("附件超过 2 MiB，无法在线预览，请下载后查看。")).toBeTruthy();
  expect(readText).not.toHaveBeenCalled();
  expect(screen.getByRole("link", { name: "下载附件" }).getAttribute("href")).toBe("blob:large");
});

test("pending text reads are aborted when the preview closes", () => {
  const file = new File(["preview content"], "notes.md", { type: "text/markdown" });
  const abort = vi.spyOn(FileReader.prototype, "abort");
  const createObjectURL = vi.fn(() => "blob:notes");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));

  const { unmount } = render(<DraftFilePreview file={file} onClose={vi.fn()} />);
  unmount();

  expect(abort).toHaveBeenCalledOnce();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:notes");
});
