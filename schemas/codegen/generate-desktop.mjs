import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const source = await readFile(resolve(root, "schemas/desktop/inference.ts"), "utf8");
const generated = `// Generated from schemas/desktop/inference.ts by just sync. Do not edit.\n${source}`;
for (const path of ["packages/runtime-local/contracts/inference.generated.ts"]) {
  const destination = resolve(root, path);
  if (process.argv.includes("--check")) {
    if ((await readFile(destination, "utf8").catch(() => null)) !== generated)
      throw new Error(`${path} is stale; run just sync`);
  } else {
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, generated);
  }
}

const limitsPath = resolve(root, "apps/backend/services/ai-gateway/internal/application/model_limits.gen.go");
const limits =
  "// Code generated from schemas/desktop/inference.ts. DO NOT EDIT.\npackage application\n\n" +
  ["modelRequestMaxBytes", "modelEventMaxBytes"]
    .map((name) => {
      const match = source.match(new RegExp("const " + name + " = ([0-9]+);"));
      if (!match) throw new Error("Missing model limit: " + name);
      return "const " + name.slice(0, 1).toUpperCase() + name.slice(1) + " = " + match[1] + "\n";
    })
    .join("");
if (process.argv.includes("--check")) {
  if ((await readFile(limitsPath, "utf8").catch(() => null)) !== limits) throw new Error("Stale model limits");
} else await writeFile(limitsPath, limits);
const bridge = `// Generated from schemas/desktop/bridge.ts by just sync. Do not edit.\n${await readFile(resolve(root, "schemas/desktop/bridge.ts"), "utf8")}`;
for (const path of [
  "packages/runtime-local/contracts/bridge.generated.ts",
  "apps/frontend/packages/shared/src/generated/desktop.ts",
]) {
  const destination = resolve(root, path);
  if (process.argv.includes("--check")) {
    if ((await readFile(destination, "utf8").catch(() => null)) !== bridge)
      throw new Error(`${path} is stale; run just sync`);
  } else {
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bridge);
  }
}

const server = `// Generated from schemas/desktop/app-server.ts by just sync. Do not edit.\n${await readFile(resolve(root, "schemas/desktop/app-server.ts"), "utf8")}`;
const serverPath = resolve(root, "packages/runtime-local/contracts/app-server.generated.ts");
if (process.argv.includes("--check")) {
  if ((await readFile(serverPath, "utf8").catch(() => null)) !== server)
    throw new Error("Local App Server contract is stale; run just sync");
} else {
  await writeFile(serverPath, server);
}
