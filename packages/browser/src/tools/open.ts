// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent launch the browser and optionally navigate to a URL. */
export default catalogTool("open", {
  description:
    "Open an authorized URL in the current browser. On this computer prefer the user's signed-in personal Chrome and reuse an exact matching tab without reloading. In a sandbox use its own browser.",
});
