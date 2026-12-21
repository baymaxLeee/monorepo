// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent read, and optionally clear, the page errors captured in the session. */
export default catalogTool("errors");
