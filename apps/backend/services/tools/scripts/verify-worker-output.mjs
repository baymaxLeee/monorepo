import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const packageRoot = resolve(".output/server/node_modules/zod");
const packageJson = JSON.parse(await readFile(resolve(packageRoot, "package.json"), "utf8"));
const requireExport = packageJson.exports?.["."]?.require;

if (typeof requireExport !== "string") {
  throw new Error("worker output zod package has no CommonJS root export");
}

await access(resolve(packageRoot, requireExport));

const world = resolve(".output/server/node_modules/@workflow/world-postgres");
await access(resolve(world, "bin/setup.js"));
await access(resolve(world, "src/drizzle/migrations/meta/_journal.json"));
