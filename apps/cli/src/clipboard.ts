import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_FILE_BYTES } from "@repo/local-agent-runtime/attachments";

import type { NativeClipboard } from "#tui";

// A copied file keeps its original path. Only bitmaps need a private PNG for
// the normal attachment pipeline, including undo and input history.
export class Clipboard {
  private directory?: string;
  private count = 0;

  async read(clipboard: NativeClipboard | undefined) {
    if (!clipboard) throw new Error("无法访问剪贴板，请拖入文件或使用终端粘贴");
    const files = await clipboard.getFilePaths?.();
    if (files?.length) {
      if (files.some((path) => /\p{Cc}/u.test(path))) throw new Error("文件路径含有控制字符，请重命名后重试");
      return { files };
    }
    const image = await clipboard.getImage();
    if (image?.length) {
      if (image.length > MAX_FILE_BYTES) throw new Error("本地附件不能超过 10 MiB");
      return { image };
    }
    const text = await clipboard.getText();
    if (text) return { text };
    throw new Error("剪贴板中没有可粘贴的内容");
  }

  save(image: Uint8Array) {
    try {
      this.directory ??= mkdtempSync(join(tmpdir(), "baymax-"));
      const path = join(this.directory, "截图-" + ++this.count + ".png");
      writeFileSync(path, image, { mode: 0o600, flag: "wx" });
      return path;
    } catch (cause) {
      throw new Error("无法暂存图片，请检查临时目录权限和可用空间", { cause });
    }
  }

  close() {
    if (!this.directory) return;
    try {
      rmSync(this.directory, { recursive: true, force: true });
      this.directory = undefined;
    } catch {
      // Cleanup must not leave the terminal in raw mode.
      process.stderr.write("临时图片未能清理，请检查 " + this.directory + "\n");
    }
  }
}
