import { catalogTool } from "../lib/catalog.js";

/** Lets the agent launch the browser and optionally navigate to a URL. */
export default catalogTool("open", {
  description:
    "Open the exact URL in the sandbox or local personal Chrome. Reuse a matching tab without reload. Read observation.snapshot.tree and refs (@e12 for [ref=e12]). browserContext is chrome, temporary (visible, separate profile) or headless (no user access). Only for a temporary window needing personal Chrome, ask the user to enable chrome://inspect/#remote-debugging in Chrome 144+ and approve the connection. Never change settings or retry denied access.",
});
