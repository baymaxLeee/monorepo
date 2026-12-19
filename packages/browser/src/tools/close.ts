// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent close the current browser session. */
export default catalogTool("close", { hiddenArguments: ["all"] });
