import type { BundledPlugin } from "./src/package.js";

export function readPlugin(directory: string, name: string): BundledPlugin;
export function readBuiltin(name: string): BundledPlugin;
