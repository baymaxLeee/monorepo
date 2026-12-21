import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import resources from "@repo/agent-product/resources";
import { rspack } from "@rspack/core";

import config from "../typescript-config.json" with { type: "json" };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function verifiedCli(source, manifestUrl) {
  const manifest = fileURLToPath(manifestUrl);
  const { name, version } = JSON.parse(await readFile(manifest, "utf8"));
  const cli = source.clis?.find((entry) => entry.identifier === name);
  if (!cli || cli.version !== version) throw new Error(`Unexpected ${name}@${version} for ${source.namespace}`);
  return manifest;
}

export async function buildLocalApp(output, entries = {}) {
  const local = resources.local;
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
    externals: {
      // Capture the approved plugin resources in the worker. No runtime disk discovery.
      "@repo/agent-product/resources": "var " + JSON.stringify({ shared: resources.shared, local }),
      electron: "commonjs electron",
      "node:sqlite": "commonjs node:sqlite",
    },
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
    const manifest = await verifiedCli(
      resources.shared.browser.source,
      import.meta.resolve("agent-browser/package.json"),
    );
    const desktopManifest = await verifiedCli(local.desktop.source, import.meta.resolve("agent-desktop/package.json"));
    // Never replace the contents of a binary while an existing worker may be running it.
    async function stageExecutable(source, name) {
      const staged = path.join(output, "." + name + "-" + process.pid);
      try {
        await copyFile(source, staged);
        await rename(staged, path.join(output, name));
      } finally {
        await rm(staged, { force: true });
      }
    }
    await stageExecutable(
      createRequire(manifest).resolve("@agent-browser/cli-darwin-" + process.arch + "/bin/agent-browser"),
      "agent-browser",
    );
    for (const name of ["agent-desktop", "agent-desktop-macos-helper"]) {
      await stageExecutable(path.join(path.dirname(desktopManifest), "bin", name + "-darwin-" + process.arch), name);
    }
    for (const file of [
      "LICENSE",
      "cli/src/native/a11y/LICENSE-axe-core.txt",
      "cli/src/native/a11y/LICENSE-axe-core-THIRD-PARTY.txt",
    ])
      await copyFile(
        path.resolve(path.dirname(manifest), file),
        path.join(output, "agent-browser-" + path.basename(file)),
      );
    for (const directory of ["agent-product", "agent-plugins"]) {
      for (const file of ["LICENSE", "NOTICE"])
        await copyFile(path.resolve(root, "..", directory, file), path.join(output, directory + "-" + file));
    }
    await copyFile(path.join(root, "LICENSE.local"), path.join(output, "LICENSE.local"));
    const ws = path.dirname(fileURLToPath(import.meta.resolve("ws/package.json")));
    await copyFile(path.join(ws, "LICENSE"), path.join(output, "ws-LICENSE"));
    for (const name of ["NOTICE", "LICENSE"])
      await copyFile(path.resolve(root, "../runtime-core", name), path.join(output, name));
    // A cleaned child environment must still start Node via process.execPath.
    await stageExecutable(process.execPath, "node");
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
