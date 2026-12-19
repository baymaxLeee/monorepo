// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent take an accessibility-tree snapshot of the page with reusable element refs for later actions. */
export default catalogTool("snapshot", { retryOnCdpError: true });
