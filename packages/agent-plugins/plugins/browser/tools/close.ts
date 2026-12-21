// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent close the current browser session. */
export default catalogTool("close", {
  hiddenArguments: ["all"],
  description:
    "Close the browser connection. This ends the sandbox browser session and loses its tabs and sign-in. Leave it open across turns unless asked to close or switching browser contexts.",
});
