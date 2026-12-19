import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, cp, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

const bundlePathForExecutable = (executable) => path.dirname(path.dirname(path.dirname(path.resolve(executable))));

const readPlistValue = async (plist, key) => {
  const { stdout } = await execute("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist]);
  return stdout.trim();
};

const isExpectedBundle = async (application, productName, bundleIdentifier) => {
  const plist = path.join(application, "Contents/Info.plist");
  const executable = path.join(application, `Contents/MacOS/${productName}`);
  try {
    await access(executable);
    await execute("/usr/bin/codesign", ["--verify", "--strict", application]);
    return (
      (await readPlistValue(plist, "CFBundleName")) === productName &&
      (await readPlistValue(plist, "CFBundleDisplayName")) === productName &&
      (await readPlistValue(plist, "CFBundleExecutable")) === productName &&
      (await readPlistValue(plist, "CFBundleIdentifier")) === bundleIdentifier
    );
  } catch {
    return false;
  }
};

export const createDevelopmentElectronBundle = async ({
  electronExecutable,
  productName,
  bundleIdentifier,
  cacheDirectory,
}) => {
  if (process.platform !== "darwin") throw new Error("Development application bundles require macOS");
  if (!productName || productName.includes("/") || productName === "." || productName === "..")
    throw new Error("Invalid development application name");

  const sourceApplication = bundlePathForExecutable(electronExecutable);
  if (path.extname(sourceApplication) !== ".app")
    throw new Error(`Electron executable is not inside a macOS application bundle: ${electronExecutable}`);

  // macOS needs the physical bundle path to issue sandbox extensions, including for /var -> /private/var.
  await mkdir(cacheDirectory, { recursive: true });
  const application = path.join(await realpath(cacheDirectory), `${productName}.app`);
  if (await isExpectedBundle(application, productName, bundleIdentifier))
    return path.join(application, `Contents/MacOS/${productName}`);

  await rm(application, { recursive: true, force: true });
  const staging = await mkdtemp(path.join(cacheDirectory, ".bundle-"));
  const stagedApplication = path.join(staging, `${productName}.app`);
  try {
    await cp(sourceApplication, stagedApplication, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
      verbatimSymlinks: true,
    });
    const contents = path.join(stagedApplication, "Contents");
    await rename(path.join(contents, "MacOS/Electron"), path.join(contents, `MacOS/${productName}`));
    const plist = path.join(contents, "Info.plist");
    for (const [key, value] of [
      ["CFBundleName", productName],
      ["CFBundleDisplayName", productName],
      ["CFBundleExecutable", productName],
      ["CFBundleIdentifier", bundleIdentifier],
    ])
      await execute("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);

    // Bind the finished bundle to its own identifier before macOS evaluates privacy permissions.
    await execute("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", stagedApplication]);
    await execute("/usr/bin/codesign", ["--verify", "--strict", "--deep", stagedApplication]);
    try {
      await rename(stagedApplication, application);
    } catch (error) {
      if (!(error && ["EEXIST", "ENOTEMPTY"].includes(error.code))) throw error;
      if (!(await isExpectedBundle(application, productName, bundleIdentifier))) throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return path.join(application, `Contents/MacOS/${productName}`);
};
