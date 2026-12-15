import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildLocalApp } from "@repo/runtime-local/build";

const root = resolve(import.meta.dirname, "..");
export function buildDesktop(output = resolve(root, "dist")) {
  return buildLocalApp(output, {
    main: resolve(root, "electron/main.ts"),
    preload: resolve(root, "electron/preload.ts"),
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildDesktop();
