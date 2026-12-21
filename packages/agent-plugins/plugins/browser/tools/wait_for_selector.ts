// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent wait until an element matching a CSS selector or `@ref` reaches a state. */
export default catalogTool("wait_for_selector");
