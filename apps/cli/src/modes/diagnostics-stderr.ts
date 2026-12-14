import { styleText } from "node:util";

import { safeText } from "../core/messages.ts";
import type { TurnNotice } from "../core/session-stream.ts";

export function writeDiagnosticsToStderr(diagnostics: readonly TurnNotice[]): void {
  for (const diagnostic of diagnostics) {
    const color = diagnostic.level === "error" ? "red" : "yellow";
    const prefix = diagnostic.level === "error" ? "Error: " : "Warning: ";
    const line = prefix + safeText(diagnostic.message);
    process.stderr.write(styleText(color, line, { stream: process.stderr }) + "\n");
  }
}
