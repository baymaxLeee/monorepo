// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent fetch a URL, or the active tab when no URL is given, as agent-readable text. */
export default catalogTool("read");
