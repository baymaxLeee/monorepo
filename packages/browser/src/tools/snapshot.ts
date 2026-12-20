// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent take an accessibility-tree snapshot of the page with reusable element refs for later actions. */
export default catalogTool("snapshot", {
  description:
    "Read the accessibility tree as text with current @refs. Produces no image or file. Set interactive:false for static messages. Reuse open's observation until the view changes. Discard stale refs after navigation or re-render.",
  retryOnCdpError: true,
});
