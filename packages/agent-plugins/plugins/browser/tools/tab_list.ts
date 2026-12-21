// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent list the open browser tabs. */
export default catalogTool("tab_list", {
  description:
    "List task tabs without changing focus. An unchanged URL can hide a new tab or dialog. Check openedTabs and activeTabId after actions. A single new child normally becomes active.",
});
