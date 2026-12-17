import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_FILE_BYTES } from "@repo/runtime-local/attachments";

import type { NativeClipboard } from "#tui";

// A copied file keeps its original path. Only bitmaps need a private PNG for
// the normal attachment pipeline, including undo and input history.
export class Clipboard {
  private directory?: string;
  private count = 0;

  async read(clipboard: NativeClipboard | undefined) {
    if (!clipboard) throw new Error("Could not access the clipboard. Drop a file or paste from the terminal.");
    const files = await clipboard.getFilePaths?.();
    if (files?.length) {
      if (files.some((path) => /\p{Cc}/u.test(path)))
        throw new Error("The file path contains control characters. Rename the file and try again.");
      return { files };
    }
    const image = await clipboard.getImage();
    if (image?.length) {
      if (image.length > MAX_FILE_BYTES) throw new Error("Attachments cannot exceed 10 MiB.");
      return { image };
    }
    const text = await clipboard.getText();
    if (text) return { text };
    throw new Error("Nothing to paste from the clipboard.");
  }

  save(image: Uint8Array) {
    try {
      this.directory ??= mkdtempSync(join(tmpdir(), "comer-"));
      const path = join(this.directory, "screenshot-" + ++this.count + ".png");
      writeFileSync(path, image, { mode: 0o600, flag: "wx" });
      return path;
    } catch (cause) {
      throw new Error("Could not save the image. Check the temporary directory permissions and free space.", { cause });
    }
  }

  close() {
    if (!this.directory) return;
    try {
      rmSync(this.directory, { recursive: true, force: true });
      this.directory = undefined;
    } catch {
      // Cleanup must not leave the terminal in raw mode.
      process.stderr.write("Could not remove temporary images. Check " + this.directory + "\n");
    }
  }
}
