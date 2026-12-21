// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent switch the session to another browser tab. */
export default catalogTool("tab_switch", {
  description: "Switch to a task tab by observed tabId. Discard previous refs and inspect the new view before acting.",
});
