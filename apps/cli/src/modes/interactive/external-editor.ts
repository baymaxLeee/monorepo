import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stripBom } from "../../utils/text.ts";

export interface ExternalEditorOptions {
  signal: AbortSignal;
  command: string;
  content: string;
}

export type ExternalEditorResult = { status: "complete"; content: string } | { status: "failed"; message: string };

export async function editInExternalEditor(options: ExternalEditorOptions): Promise<ExternalEditorResult> {
  let directory: string | undefined;
  try {
    directory = mkdtempSync(join(tmpdir(), "comer-editor-"));
    const filePath = join(directory, "prompt.md");
    writeFileSync(filePath, options.content, { mode: 0o600 });
    const [editor, ...editorArgs] = options.command.trim().split(/\s+/);
    const exit = await new Promise<number | NodeJS.Signals | null>((resolve) => {
      const child = spawn(editor!, [...editorArgs, filePath], {
        stdio: "inherit",
        signal: options.signal,
      });
      child.on("error", () => resolve(null));
      child.on("close", (code, signal) => resolve(code ?? signal));
    });

    if (exit === null) {
      return { status: "failed", message: `Could not start editor ${options.command}` };
    }
    if (exit !== 0) {
      return {
        status: "failed",
        message: `Editor exited with ${typeof exit === "number" ? `code ${exit}` : exit}. Draft preserved.`,
      };
    }

    return { status: "complete", content: stripBom(readFileSync(filePath, "utf-8")).replace(/\n$/, "") };
  } catch (error) {
    return {
      status: "failed",
      message: `Editing failed. ${error instanceof Error ? error.message : String(error)}. Draft preserved.`,
    };
  } finally {
    try {
      if (directory) rmSync(directory, { recursive: true, force: true });
    } catch {
      // Cleanup is best effort.
    }
  }
}
