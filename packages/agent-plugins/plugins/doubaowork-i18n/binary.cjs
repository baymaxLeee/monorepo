// Resolve only the verified npm installation. Never look up a program in the user's workspace or PATH.
const { dirname, join } = require("node:path");
const { name, version } = require("@larksuite/cli/package.json");
const cli = require("./plugin.json").extensions["com.comer"].clis[0];
if (cli.identifier !== name || cli.version !== version || cli.bin !== "lark-cli")
  throw new Error("Unexpected Lark CLI distribution");
const root = dirname(require.resolve("@larksuite/cli/package.json"));
module.exports = { path: join(root, "bin", cli.bin), license: join(root, "LICENSE") };
