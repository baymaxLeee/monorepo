import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { rspack } from "@rspack/core";

import config from "../typescript-config.json" with { type: "json" };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export async function buildLocalApp(output, entries = {}) {
  await mkdir(output, { recursive: true });
  const compiler = rspack({
    context: root,
    mode: "production",
    target: "node",
    devtool: false,
    plugins: [
      // Bundled modules using createRequire must resolve from the installed bundle.
      new rspack.DefinePlugin({ "import.meta.url": 'require("node:url").pathToFileURL(__filename).href' }),
    ],
    entry: {
      ...entries,
      // A live App Server must never load chunks from a replaced client installation.
      "runtime-worker": { import: "./src/runtime-worker.ts", asyncChunks: false },
      "file-worker": { import: "./src/file-worker.ts", asyncChunks: false },
      "app-server": { import: "./src/server.ts", asyncChunks: false },
    },
    output: { path: output, filename: "[name].cjs", library: { type: "commonjs2" } },
    resolve: { extensions: [".ts", ".js", ".json"], extensionAlias: { ".js": [".ts", ".js"] } },
    externals: { electron: "commonjs electron", "node:sqlite": "commonjs node:sqlite" },
    module: {
      rules: [
        { test: /\.(?:sbpl|md)$/, resourceQuery: /raw/, type: "asset/source" },
        {
          test: /\.ts$/,
          loader: "builtin:swc-loader",
          options: { jsc: { parser: { syntax: "typescript" }, target: config.compilerOptions.target.toLowerCase() } },
        },
      ],
    },
    optimization: { minimize: false },
  });
  await new Promise((resolve, reject) => {
    compiler.run((error, stats) => {
      compiler.close((closeError) => {
        if (error || closeError || stats?.hasErrors())
          reject(error ?? closeError ?? new Error(stats.toString({ all: false, errors: true })));
        else {
          console.log(stats?.toString({ all: false, timings: true }));
          resolve();
        }
      });
    });
  });
  if (process.platform === "darwin") {
    // The official CLI loads playwright-core assets relative to its package. Ship its
    // own locked dependency and licenses without consulting a project or a global npx.
    const manifest = fileURLToPath(import.meta.resolve("@playwright/mcp/package.json"));
    const core = path.dirname(createRequire(manifest).resolve("playwright-core/package.json"));
    const browser = path.join(output, "playwright-mcp");
    await rm(browser, { recursive: true, force: true });
    await mkdir(browser);
    for (const name of ["cli.js", "package.json", "LICENSE"])
      await copyFile(path.join(path.dirname(manifest), name), path.join(browser, name));
    await cp(core, path.join(browser, "node_modules/playwright-core"), { recursive: true });
    await copyFile(path.join(root, "LICENSE.local"), path.join(output, "LICENSE.local"));
    for (const name of ["NOTICE", "LICENSE"])
      await copyFile(path.resolve(root, "../runtime-core", name), path.join(output, name));
    // A cleaned child environment must still start Node via process.execPath.
    // Never truncate an executable that a running App Server can still have mapped.
    const executable = path.join(output, ".node-" + process.pid);
    try {
      await copyFile(process.execPath, executable);
      await rename(executable, path.join(output, "node"));
    } finally {
      await rm(executable, { force: true });
    }
    await copyFile(path.resolve(process.execPath, "../../LICENSE"), path.join(output, "node-LICENSE"));
    execFileSync(
      "/usr/bin/xcrun",
      [
        "clang",
        "-O2",
        "-Wall",
        "-Wextra",
        "-Werror",
        path.join(root, "native/supervisor.c"),
        "-o",
        path.join(output, "supervisor"),
      ],
      { stdio: "inherit" },
    );
  } else {
    console.log("Native macOS supervisor is built only on macOS; local execution is unavailable on this platform.");
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildLocalApp(path.join(root, "dist"));
