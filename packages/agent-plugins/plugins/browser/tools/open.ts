// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { catalogTool } from "../lib/catalog.js";

/** Lets the agent launch the browser and optionally navigate to a URL. */
export default catalogTool("open", {
  description:
    "Open the exact authorized URL in the sandbox browser or local signed-in personal Chrome. Reuse a matching tab without reload. Start with observation.snapshot.tree and refs (@e12 for [ref=e12]). If browserContext is temporary, local sign-in is unavailable. If needed, ask the user to enable remote debugging at chrome://inspect/#remote-debugging in Chrome 144+ and approve the connection. Wait for them. Never change settings or retry denied access.",
});
