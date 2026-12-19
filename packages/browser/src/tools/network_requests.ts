// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent list the network requests captured in the browser session. */
export default catalogTool("network_requests");
