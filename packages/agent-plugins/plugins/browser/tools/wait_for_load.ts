// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent wait until the page reaches a load state. */
export default catalogTool("wait_for_load", {
  description:
    "Wait for a known load state. Verify the expected outcome separately. An input value or networkidle alone cannot confirm success.",
});
