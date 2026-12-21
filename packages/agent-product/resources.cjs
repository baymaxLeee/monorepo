const { join } = require("node:path");
const { readPlugin } = require("@repo/agent-plugins/package");

// The worker bundles these approved packages, without runtime filesystem discovery.
const directory = join(__dirname, "plugins");
module.exports = {
  bundled: {
    get browser() {
      return readPlugin(directory, "browser");
    },
    get desktop() {
      return readPlugin(directory, "desktop");
    },
  },
  get cloud() {
    return ["knowledge", "canvas"].map((name) => readPlugin(directory, name));
  },
};
