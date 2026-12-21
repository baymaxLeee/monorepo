// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent reload the current page. */
export default catalogTool("reload", { description: "Reload the current page only when requested." });
