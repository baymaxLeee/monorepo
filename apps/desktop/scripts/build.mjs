import { resolve } from "node:path";

import { buildLocalApp } from "@repo/runtime-local/build";
const root = resolve(import.meta.dirname, "..");
await buildLocalApp(resolve(root, "dist"), {
  main: resolve(root, "electron/main.ts"),
  preload: resolve(root, "electron/preload.ts"),
});
