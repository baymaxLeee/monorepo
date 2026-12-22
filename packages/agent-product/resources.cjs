const { readBuiltin } = require("@repo/agent-plugins/package");

// The only list of packages shipped to each target. Loading a target never
// reads the other host's resources. The local build serializes shared + local.
function entry(name, access, native = false) {
  return { source: readBuiltin(name), access, native };
}
module.exports = {
  shared: {
    browser: entry("browser", "default", true),
    "doubaowork-i18n": entry("doubaowork-i18n", "default", true),
  },
  get local() {
    return { desktop: entry("desktop", "default", true) };
  },
  get cloud() {
    return {
      knowledge: entry("knowledge", "mcp"),
      canvas: entry("canvas", "mcp"),
    };
  },
};
