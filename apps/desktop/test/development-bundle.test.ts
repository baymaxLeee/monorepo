import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { createDevelopmentElectronBundle } from "../scripts/development-bundle.mjs";

const execute = promisify(execFile);

it.skipIf(process.platform !== "darwin")("launches development through a Comer macOS application bundle", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "comer-development-bundle-test-"));
  try {
    const source = path.join(fixture, "Electron.app");
    const sourceExecutable = path.join(source, "Contents/MacOS/Electron");
    await mkdir(path.dirname(sourceExecutable), { recursive: true });
    const main = path.join(fixture, "main.c");
    await writeFile(main, "int main(void) { return 0; }");
    await execute("/usr/bin/clang", [main, "-o", sourceExecutable]);
    await writeFile(
      path.join(source, "Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key><string>Electron</string>
  <key>CFBundleExecutable</key><string>Electron</string>
  <key>CFBundleIdentifier</key><string>com.github.Electron</string>
  <key>CFBundleName</key><string>Electron</string>
</dict>
</plist>`,
    );

    const alias = path.join(fixture, "alias");
    await symlink(fixture, alias);
    const options = {
      electronExecutable: sourceExecutable,
      productName: "Comer",
      bundleIdentifier: "com.comer.desktop",
      cacheDirectory: path.join(alias, "cache"),
    };
    const executable = await createDevelopmentElectronBundle(options);

    const physical = await realpath(path.join(fixture, "cache/Comer.app/Contents/MacOS/Comer"));
    expect(executable).toBe(physical);
    expect(await createDevelopmentElectronBundle(options)).toBe(physical);
    const app = path.join(fixture, "cache/Comer.app");
    await execute("/usr/bin/codesign", ["--verify", "--strict", "--deep", app]);
    expect((await execute("/usr/bin/codesign", ["-dv", app])).stderr).toContain("Identifier=com.comer.desktop");
    const plist = path.join(fixture, "cache/Comer.app/Contents/Info.plist");
    for (const [key, value] of [
      ["CFBundleName", "Comer"],
      ["CFBundleDisplayName", "Comer"],
      ["CFBundleExecutable", "Comer"],
      ["CFBundleIdentifier", "com.comer.desktop"],
    ]) {
      const result = await execute("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist]);
      expect(result.stdout.trim()).toBe(value);
    }
    expect(await readFile(path.join(source, "Contents/Info.plist"), "utf8")).toContain(">Electron<");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
