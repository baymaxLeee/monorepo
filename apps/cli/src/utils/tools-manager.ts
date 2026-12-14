import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export function getToolPath(tool: "fd"): string | null {
  for (const directory of process.env.PATH?.split(delimiter) ?? []) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, tool);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      continue;
    }
  }
  return null;
}
