import { catalogTool } from "../lib/catalog.js";

/** Lets the agent reload the current page. */
export default catalogTool("reload", { description: "Reload the current page only when requested." });
