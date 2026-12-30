import { createProductCatalog } from "./plugins.js";
import { sharedPlugins, type SharedPorts } from "./shared-plugins.js";

export { browser } from "./browser.js";
export const cloudCatalog = createProductCatalog<SharedPorts>("cloud", sharedPlugins);
